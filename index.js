const {
  Client,
  GatewayIntentBits,
  PermissionsBitField,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  ChannelType,
  REST,
  Routes,
  SlashCommandBuilder,
} = require("discord.js");
const WebSocket = require("ws");
const http = require("http");
const fs = require("fs");
const path = require("path");

// Prefer environment variables; fall back to local values until moved to Koyeb env/secrets
const TOKEN = process.env.DISCORD_TOKEN || "MTU3NjE0NzMxNTU0NTA4ODA1Nw.GoqAVj.CKTTpP94Eau1fpdTjyPuk_9gS268LWZWRlL6os";

// MerlionMC Panel Bridge Config
const MERLION_SERVER_ID = process.env.MERLION_SERVER_ID || "aclcbsitsmp";
const MERLION_MM_SESSION = process.env.MERLION_MM_SESSION || "pq_suMeEFfrMNaHx3kSPl5XkTrXPVGLaZVQo6YJodlA";

// Koyeb / HTTP Health Server Config
const PORT = Number(process.env.PORT) || 8080;

// Browser Headers to Bypass Cloudflare 403
const CF_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  "Accept": "application/json, text/plain, */*",
  "Referer": `https://merlionmchost.xyz/dashboard/servers/${MERLION_SERVER_ID}`,
  "Cookie": `mm_consent=essential; mm_session=${MERLION_MM_SESSION}`,
};

// Display Connection Info
const MC_JAVA_IP = "aclcbsitsmp.mrlmc.xyz";
const MC_BEDROCK_IP = "aclcbsitsmp.mrlmc.xyz";
const MC_BEDROCK_PORT = "19468";

const QUEUE_FILE = path.join(__dirname, "pending_whitelist.json");
const STATUS_FILE = path.join(__dirname, "status_message.json");

const IGN_REGEX = /^\.?[A-Za-z0-9_]{1,19}$/;
const DISCORD_ID_REGEX = /^\d{17,20}$/;

let isSyncing = false;

function isValidIgn(ign) {
  return typeof ign === "string" && IGN_REGEX.test(ign);
}

function loadJson(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function saveJson(file, data) {
  const tempFile = `${file}.tmp`;
  fs.writeFileSync(tempFile, JSON.stringify(data, null, 2));
  fs.renameSync(tempFile, file);
}

function addToQueue(userId, ign, staffTag) {
  if (!DISCORD_ID_REGEX.test(userId) || !isValidIgn(ign)) return;
  const queue = loadJson(QUEUE_FILE, []);
  if (!queue.some((item) => item.ign.toLowerCase() === ign.toLowerCase())) {
    queue.push({ userId, ign, staffTag, addedAt: new Date().toISOString() });
    saveJson(QUEUE_FILE, queue);
  }
}

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
});

function isStaff(member) {
  if (!member) return false;
  return (
    member.permissions.has(PermissionsBitField.Flags.Administrator) ||
    member.roles.cache.some((r) => r.name === "[Kuya]" || r.name === "[House Staff]")
  );
}

function openMerlionConsoleSocket() {
  return new WebSocket(
    `wss://merlionmchost.xyz/api/servers/${MERLION_SERVER_ID}/console`,
    {
      headers: {
        ...CF_HEADERS,
        "Origin": "https://merlionmchost.xyz",
      },
    }
  );
}

// 2. MerlionMC WebSocket Console Command with Headers
function sendMerlionConsoleCommand(commandStr) {
  return new Promise((resolve, reject) => {
    const ws = openMerlionConsoleSocket();

    const timeout = setTimeout(() => {
      try { ws.close(); } catch {}
      reject(new Error("WebSocket console timeout"));
    }, 8000);

    ws.on("open", () => {
      ws.send(JSON.stringify({ command: commandStr }));
    });

    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.type === "result" && msg.command === commandStr) {
          clearTimeout(timeout);
          try { ws.close(); } catch {}
          resolve(msg.text || "Command executed");
        }
      } catch {}
    });

    ws.on("error", (err) => {
      clearTimeout(timeout);
      reject(err);
    });
  });
}

// 2b. Live Player Count & Names via Console `list` Command
function fetchPlayersFromConsole() {
  return new Promise((resolve) => {
    const ws = openMerlionConsoleSocket();

    const finish = (result) => {
      try { ws.close(); } catch {}
      resolve(result);
    };

    const timeout = setTimeout(() => finish(null), 4000);

    ws.on("open", () => {
      ws.send(JSON.stringify({ command: "list" }));
    });

    ws.on("message", (raw) => {
      const rawStr = raw.toString();
      let text = rawStr;
      try {
        const msg = JSON.parse(rawStr);
        if (msg.type === "result" || msg.type === "log") {
          text = String(msg.text || "");
        } else {
          return;
        }
      } catch {}

      const match = text.match(/There are (\d+) of a max of (\d+) players online:\s*(.*)$/i);
      if (match) {
        clearTimeout(timeout);
        const onlineCount = Number(match[1]) || 0;
        const maxPlayers = Number(match[2]) || 20;
        const rawNames = match[3].trim();
        const playerList = rawNames
          ? rawNames.split(",").map((n) => n.trim()).filter(Boolean)
          : [];

        finish({ onlineCount, maxPlayers, playerList });
      }
    });

    ws.on("error", () => {
      clearTimeout(timeout);
      finish(null);
    });
  });
}

// 1. MerlionMC API Status with Browser Spoofing + Console Player Sync
async function fetchMerlionServerStatus() {
  try {
    const res = await fetch(`https://merlionmchost.xyz/api/servers/${MERLION_SERVER_ID}`, {
      headers: CF_HEADERS,
    });

    if (!res.ok) {
      console.error("[MerlionMC API Error]", res.status);
      return { isOnline: false, onlineCount: 0, maxPlayers: 20, playerList: [] };
    }

    const data = await res.json();
    const isOnline = data.status === "running";
    let onlineCount = data.players?.online ?? 0;
    let maxPlayers = data.players?.max ?? data.settings?.maxPlayers ?? 20;
    let playerList = Array.isArray(data.players?.names) ? data.players.names : [];

    if (isOnline) {
      const consoleStatus = await fetchPlayersFromConsole();
      if (consoleStatus) {
        onlineCount = consoleStatus.onlineCount;
        maxPlayers = consoleStatus.maxPlayers;
        playerList = consoleStatus.playerList;
      }
    }

    return { isOnline, onlineCount, maxPlayers, playerList };
  } catch (err) {
    console.error("[MerlionMC Fetch Error]", err.message);
    return { isOnline: false, onlineCount: 0, maxPlayers: 20, playerList: [] };
  }
}

function buildRulesPayload() {
  const verifyEmbed = new EmbedBuilder()
    .setTitle("Welcome sa Bahay ni Kuya — ACLC BSIT SMP! 👁️⛏️")
    .setDescription(
      "Bago ka pumasok sa loob ng server, basahin muna ang house rules ni **[Kuya]**:\n" +
      "1. **Whitelist Required:** Kailangan mo munang i-register ang Minecraft IGN mo sa **`#whitelist`** at hintayin ang approval bago ka makapag-join sa SMP.\n" +
      "2. **Bawal ang griefing, pagnanakaw, at random PvP** nang walang paalam.\n" +
      "3. **Bawal ang X-ray, hacked clients, o kahit anong unfair exploits.**\n" +
      "4. **Respect all Housemates at Houseguests** sa chat at in-game.\n\n" +
      "I-click ang **✅ Verify** sa baba para ma-unlock ang `#portal`, piliin ang role mo, at ma-access ang `#whitelist`!"
    )
    .setColor("#2ecc71");

  const verifyRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId("btn_verify")
      .setLabel("✅ Verify")
      .setStyle(ButtonStyle.Success)
  );

  return { embeds: [verifyEmbed], components: [verifyRow] };
}

function buildStatusEmbed(isOnline, onlineCount = 0, maxPlayers = 20, playerList = []) {
  const connectionFields = [
    { name: "☕ Java Edition IP", value: `\`${MC_JAVA_IP}\``, inline: true },
    { name: "📱 Bedrock IP & Port", value: `IP: \`${MC_BEDROCK_IP}\`\nPort: \`${MC_BEDROCK_PORT}\``, inline: true },
  ];

  if (isOnline) {
    let playersDisplay = "*Walang naka-join sa loob ngayon (mag-i-sleep ito after 5 mins kung walang pumasok).*";
    if (playerList.length > 0) {
      playersDisplay = playerList.map((p) => `• \`${p}\``).join("\n");
    } else if (onlineCount > 0) {
      playersDisplay = `*May **${onlineCount}** player(s) sa loob.*`;
    }

    return new EmbedBuilder()
      .setTitle("🟢 ACLC BSIT SMP — Server is ONLINE")
      .setDescription("Gising at active ang Minecraft server! Pwede na kayong pumasok gamit ang details sa baba.")
      .setColor("#2ecc71")
      .addFields(
        ...connectionFields,
        { name: "Players Online", value: `**${onlineCount} / ${maxPlayers}**`, inline: true },
        { name: "Mga Naka-Join Ngayon", value: playersDisplay }
      )
      .setFooter({ text: "Auto-updates every 30 seconds" })
      .setTimestamp();
  } else {
    return new EmbedBuilder()
      .setTitle("💤 ACLC BSIT SMP — Server is SLEEPING")
      .setDescription(
        "Naka-sleep mode ang Minecraft server dahil walang naka-online.\n\n" +
        "**Paano gisingin:** Mag-attempt lang mag-join sa Minecraft gamit ang IP/Port sa baba, at **magbo-boot up ito after ~2 minutes**!"
      )
      .setColor("#f39c12")
      .addFields(
        ...connectionFields,
        { name: "Status", value: "💤 Hibernating (Join to wake up)", inline: true }
      )
      .setFooter({ text: "Auto-updates every 30 seconds" })
      .setTimestamp();
  }
}

async function syncServerAndQueue() {
  if (isSyncing) return;
  isSyncing = true;

  try {
    const queue = loadJson(QUEUE_FILE, []);
    const statusInfo = loadJson(STATUS_FILE, null);

    const { isOnline, onlineCount, maxPlayers, playerList } = await fetchMerlionServerStatus();

    if (isOnline && queue.length > 0) {
      const remaining = [];
      for (const item of queue) {
        if (!isValidIgn(item.ign)) continue;
        try {
          await sendMerlionConsoleCommand(`whitelist add ${item.ign}`);
          if (DISCORD_ID_REGEX.test(item.userId)) {
            const targetUser = await client.users.fetch(item.userId).catch(() => null);
            if (targetUser) {
              await targetUser
                .send(
                  `✅ Gising na ang **ACLC BSIT SMP** server at na-whitelist na ang IGN mong \`${item.ign}\`!\n` +
                  `• **Java IP:** \`${MC_JAVA_IP}\`\n` +
                  `• **Bedrock IP:** \`${MC_BEDROCK_IP}\` | **Port:** \`${MC_BEDROCK_PORT}\``
                )
                .catch(() => {});
            }
          }
        } catch {
          remaining.push(item);
        }
      }
      saveJson(QUEUE_FILE, remaining);
    }

    if (statusInfo && statusInfo.channelId && statusInfo.messageId) {
      try {
        const channel = await client.channels.fetch(statusInfo.channelId);

        const targetChannelName = isOnline ? "server-status-🟢" : "server-status-💤";
        if (channel && channel.name !== targetChannelName) {
          await channel
            .setName(targetChannelName)
            .then(() => console.log(`[Status] Channel renamed to ${targetChannelName}`))
            .catch((err) => console.error("[Status Rename Error]", err.message));
        }

        if (channel && channel.messages) {
          const msg = await channel.messages.fetch(statusInfo.messageId);
          await msg.edit({ embeds: [buildStatusEmbed(isOnline, onlineCount, maxPlayers, playerList)] });
        }
      } catch (err) {
        console.error("[Status Update Error]", err.message);
      }
    }
  } finally {
    isSyncing = false;
  }
}

setInterval(syncServerAndQueue, 30000);

client.once("ready", async () => {
  console.log(`Logged in as ${client.user.tag}`);
  const commands = [
    new SlashCommandBuilder()
      .setName("setup-whitelist")
      .setDescription("Setup ONLY #whitelist and #whitelist-requests")
      .setDefaultMemberPermissions(PermissionsBitField.Flags.Administrator)
      .toJSON(),
    new SlashCommandBuilder()
      .setName("update-rules")
      .setDescription("Post the updated #rules embed with whitelist reminder")
      .setDefaultMemberPermissions(PermissionsBitField.Flags.Administrator)
      .toJSON(),
    new SlashCommandBuilder()
      .setName("setup-status")
      .setDescription("Create live #server-status channel showing Online/Sleeping & active players")
      .setDefaultMemberPermissions(PermissionsBitField.Flags.Administrator)
      .toJSON(),
  ];

  const rest = new REST({ version: "10" }).setToken(TOKEN);
  await rest.put(Routes.applicationCommands(client.user.id), { body: commands });
  console.log("Slash commands registered!");
  syncServerAndQueue();
});

client.on("guildMemberAdd", async (member) => {
  const unverifiedRole = member.guild.roles.cache.find((r) => r.name === "Unverified");
  if (unverifiedRole) await member.roles.add(unverifiedRole).catch(console.error);
});

client.on("interactionCreate", async (interaction) => {
  if (interaction.isChatInputCommand() && interaction.commandName === "update-rules") {
    if (!interaction.guild) return;
    await interaction.deferReply({ ephemeral: true });
    const rulesChannel = interaction.guild.channels.cache.find(
      (c) => c.name.includes("rules") && !c.name.includes("staff")
    );
    if (!rulesChannel) return interaction.editReply("❌ Hindi mahanap ang `#rules` channel.");

    await rulesChannel.send(buildRulesPayload());
    return interaction.editReply("✅ Na-post na ang updated `#rules`!");
  }

  if (interaction.isChatInputCommand() && interaction.commandName === "setup-status") {
    if (!interaction.guild) return;
    await interaction.deferReply({ ephemeral: true });
    const guild = interaction.guild;

    const importantCategory = guild.channels.cache.find(
      (c) => c.type === ChannelType.GuildCategory && c.name.toLowerCase().includes("important")
    );

    let statusChannel = guild.channels.cache.find((c) => c.name.includes("server-status"));
    if (!statusChannel) {
      statusChannel = await guild.channels.create({
        name: "server-status-💤",
        type: ChannelType.GuildText,
        parent: importantCategory?.id || null,
      });
    }

    const sentMsg = await statusChannel.send({ embeds: [buildStatusEmbed(false)] });
    saveJson(STATUS_FILE, { channelId: statusChannel.id, messageId: sentMsg.id });
    syncServerAndQueue();

    return interaction.editReply(`✅ Ready na ang ${statusChannel}!`);
  }

  if (interaction.isChatInputCommand() && interaction.commandName === "setup-whitelist") {
    if (!interaction.guild) return;
    await interaction.deferReply({ ephemeral: true });
    const guild = interaction.guild;

    const housematesRole = guild.roles.cache.find((r) => r.name === "[Housemates]");
    const houseguestsRole = guild.roles.cache.find((r) => r.name === "[Houseguests]");
    const staffRole = guild.roles.cache.find((r) => r.name === "[House Staff]");

    if (!housematesRole || !houseguestsRole) {
      return interaction.editReply("❌ Hindi mahanap ang `[Housemates]` o `[Houseguests]` role.");
    }

    const importantCategory = guild.channels.cache.find((c) => c.type === ChannelType.GuildCategory && c.name.toLowerCase().includes("important"));
    const staffCategory = guild.channels.cache.find((c) => c.type === ChannelType.GuildCategory && c.name.toLowerCase().includes("staff"));

    let whitelistChannel = guild.channels.cache.find((c) => c.name === "whitelist");
    if (!whitelistChannel) {
      whitelistChannel = await guild.channels.create({
        name: "whitelist",
        type: ChannelType.GuildText,
        parent: importantCategory?.id || null,
      });
    }

    let whitelistLogChannel = guild.channels.cache.find((c) => c.name === "whitelist-requests");
    if (!whitelistLogChannel) {
      whitelistLogChannel = await guild.channels.create({
        name: "whitelist-requests",
        type: ChannelType.GuildText,
        parent: staffCategory?.id || null,
      });
    }

    const staffOverwrites = [
      { id: guild.roles.everyone.id, deny: [PermissionsBitField.Flags.ViewChannel] },
      { id: housematesRole.id, deny: [PermissionsBitField.Flags.ViewChannel] },
      { id: houseguestsRole.id, deny: [PermissionsBitField.Flags.ViewChannel] },
    ];
    if (staffRole) {
      staffOverwrites.push({
        id: staffRole.id,
        allow: [PermissionsBitField.Flags.ViewChannel, PermissionsBitField.Flags.SendMessages, PermissionsBitField.Flags.ReadMessageHistory],
      });
    }
    await whitelistLogChannel.permissionOverwrites.set(staffOverwrites);

    await whitelistChannel.permissionOverwrites.set([
      { id: guild.roles.everyone.id, deny: [PermissionsBitField.Flags.ViewChannel, PermissionsBitField.Flags.SendMessages] },
      { id: housematesRole.id, allow: [PermissionsBitField.Flags.ViewChannel, PermissionsBitField.Flags.ReadMessageHistory] },
      { id: houseguestsRole.id, allow: [PermissionsBitField.Flags.ViewChannel, PermissionsBitField.Flags.ReadMessageHistory] },
    ]);

    const wlEmbed = new EmbedBuilder()
      .setTitle("Minecraft Whitelist Registration ⛏️📋")
      .setDescription(
        "Para makapasok sa **ACLC BSIT SMP** Minecraft server, i-register muna ang iyong account.\n\n" +
        "**Piliin ang platform na gamit mo sa baba** at i-type ang iyong exact Minecraft IGN:"
      )
      .setColor("#f1c40f");

    const wlRow = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId("wl_java").setLabel("☕ Java Edition").setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId("wl_bedrock").setLabel("📱 Bedrock / PE / Console").setStyle(ButtonStyle.Primary)
    );

    await whitelistChannel.send({ embeds: [wlEmbed], components: [wlRow] });
    return interaction.editReply("✅ Done! Ready na ang `#whitelist` at `#whitelist-requests`.");
  }

  if (interaction.isButton()) {
    if (!interaction.guild || !interaction.member) return;
    const member = interaction.member;
    const guild = interaction.guild;

    const housematesRole = guild.roles.cache.find((r) => r.name === "[Housemates]");
    const houseguestsRole = guild.roles.cache.find((r) => r.name === "[Houseguests]");
    const verifiedRole = guild.roles.cache.find((r) => r.name === "Verified");
    const unverifiedRole = guild.roles.cache.find((r) => r.name === "Unverified");
    const staffRole = guild.roles.cache.find((r) => r.name === "[House Staff]");

    if (interaction.customId === "btn_verify") {
      if (verifiedRole) await member.roles.add(verifiedRole);
      if (unverifiedRole) await member.roles.remove(unverifiedRole);
      return interaction.reply({ content: "✅ Verified ka na! Punta ka na sa **#portal** para pumili ng role.", ephemeral: true });
    }

    if (interaction.customId === "btn_housemate") {
      if (housematesRole) await member.roles.add(housematesRole);
      if (houseguestsRole) await member.roles.remove(houseguestsRole);
      if (verifiedRole) await member.roles.remove(verifiedRole);
      return interaction.reply({ content: "💻 Welcome sa Bahay ni Kuya, **[Housemate]**!", ephemeral: true });
    }

    if (interaction.customId === "btn_houseguest") {
      if (houseguestsRole) await member.roles.add(houseguestsRole);
      if (housematesRole) await member.roles.remove(housematesRole);
      if (verifiedRole) await member.roles.remove(verifiedRole);
      return interaction.reply({ content: "👋 Welcome sa Bahay ni Kuya, **[Houseguest]**!", ephemeral: true });
    }

    if (interaction.customId === "wl_java" || interaction.customId === "wl_bedrock") {
      const platform = interaction.customId === "wl_java" ? "Java" : "Bedrock";
      const modal = new ModalBuilder()
        .setCustomId(`modal_wl_${platform}`)
        .setTitle(`Whitelist Request (${platform})`);

      const ignInput = new TextInputBuilder()
        .setCustomId("mc_ign")
        .setLabel(`Exact Minecraft ${platform} IGN`)
        .setPlaceholder("Halimbawa: Steve123")
        .setStyle(TextInputStyle.Short)
        .setMinLength(1)
        .setMaxLength(19)
        .setRequired(true);

      const noteInput = new TextInputBuilder()
        .setCustomId("mc_note")
        .setLabel("Year & Section / Sino nag-invite")
        .setPlaceholder("Halimbawa: BSIT 1st Year - IT11A")
        .setStyle(TextInputStyle.Short)
        .setRequired(true);

      modal.addComponents(
        new ActionRowBuilder().addComponents(ignInput),
        new ActionRowBuilder().addComponents(noteInput)
      );
      return interaction.showModal(modal);
    }

    if (
      interaction.customId.startsWith("interview_wl_") ||
      interaction.customId.startsWith("approve_wl_") ||
      interaction.customId.startsWith("reject_wl_") ||
      interaction.customId === "close_ticket"
    ) {
      if (!isStaff(member)) {
        return interaction.reply({
          content: "⛔ Si **[Kuya]** at **[House Staff]** lang ang pwedeng pumindot ng button na 'yan!",
          ephemeral: true,
        });
      }
    }

    if (interaction.customId.startsWith("interview_wl_")) {
      await interaction.deferReply({ ephemeral: true });
      const [, , userId, ...ignParts] = interaction.customId.split("_");
      const targetIgn = ignParts.join("_");

      if (!DISCORD_ID_REGEX.test(userId) || !isValidIgn(targetIgn)) {
        return interaction.editReply("❌ Invalid whitelist request data.");
      }

      const applicant = await guild.members.fetch(userId).catch(() => null);
      if (!applicant) return interaction.editReply("❌ Wala na sa Discord server yung applicant.");

      const staffCategory = guild.channels.cache.find(
        (c) => c.type === ChannelType.GuildCategory && c.name.toLowerCase().includes("staff")
      );

      const ticketOverwrites = [
        { id: guild.roles.everyone.id, deny: [PermissionsBitField.Flags.ViewChannel] },
        {
          id: applicant.id,
          allow: [PermissionsBitField.Flags.ViewChannel, PermissionsBitField.Flags.SendMessages, PermissionsBitField.Flags.ReadMessageHistory],
        },
      ];
      if (staffRole) {
        ticketOverwrites.push({
          id: staffRole.id,
          allow: [PermissionsBitField.Flags.ViewChannel, PermissionsBitField.Flags.SendMessages, PermissionsBitField.Flags.ReadMessageHistory],
        });
      }

      const ticketChannel = await guild.channels.create({
        name: `interview-${applicant.user.username.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 20) || "user"}`,
        type: ChannelType.GuildText,
        parent: staffCategory?.id || null,
        permissionOverwrites: ticketOverwrites,
      });

      const ticketEmbed = new EmbedBuilder()
        .setTitle("🎤 Confession Room — Whitelist Security Interview")
        .setDescription(
          `Hello ${applicant}! Bago ka i-whitelist ni **[Kuya]** sa **ACLC BSIT SMP**, may mabilis na security check lang ang **[House Staff]**.\n\n` +
          `**Target IGN:** \`${targetIgn}\`\n` +
          `*Kapag pasado na siya, pindutin lang ng staff ang **✅ Pass & Whitelist** sa baba!*`
        )
        .setColor("#3498db");

      const ticketActions = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`approve_wl_${userId}_${targetIgn}`)
          .setLabel("✅ Pass & Whitelist")
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
          .setCustomId("close_ticket")
          .setLabel("❌ Fail / Close Ticket")
          .setStyle(ButtonStyle.Danger)
      );

      await ticketChannel.send({
        content: `${applicant} ${staffRole ? `<@&${staffRole.id}>` : ""}`,
        embeds: [ticketEmbed],
        components: [ticketActions],
      });

      const logEmbed = EmbedBuilder.from(interaction.message.embeds[0])
        .setColor("#3498db")
        .addFields({ name: "🎤 Under Interview", value: `Ticket: ${ticketChannel}` });

      await interaction.message.edit({ embeds: [logEmbed] });
      return interaction.editReply(`✅ Nagawa na ang interview ticket: ${ticketChannel}`);
    }

    if (interaction.customId.startsWith("approve_wl_")) {
      await interaction.deferUpdate();
      const [, , userId, ...ignParts] = interaction.customId.split("_");
      const targetIgn = ignParts.join("_");

      if (!DISCORD_ID_REGEX.test(userId) || !isValidIgn(targetIgn)) {
        return interaction.followUp({ content: "❌ Invalid IGN or user ID format.", ephemeral: true });
      }

      const targetUser = await client.users.fetch(userId).catch(() => null);

      const serverDetailsText =
        `• **Java IP:** \`${MC_JAVA_IP}\`\n` +
        `• **Bedrock IP:** \`${MC_BEDROCK_IP}\` | **Port:** \`${MC_BEDROCK_PORT}\``;

      try {
        const mcResponse = await sendMerlionConsoleCommand(`whitelist add ${targetIgn}`);

        const updatedEmbed = EmbedBuilder.from(interaction.message.embeds[0])
          .setColor("#2ecc71")
          .addFields({
            name: "✅ Approved & Whitelisted",
            value: `Approved by ${interaction.user}\nConsole Reply: \`${mcResponse}\``,
          });

        await interaction.editReply({ embeds: [updatedEmbed], components: [] });

        if (targetUser) {
          await targetUser
            .send(
              `✅ Pasado at whitelisted ka na sa **ACLC BSIT SMP**! Pwede ka nang pumasok gamit ang IGN na \`${targetIgn}\`.\n${serverDetailsText}`
            )
            .catch(() => {});
        }
      } catch {
        addToQueue(userId, targetIgn, interaction.user.tag);

        const queuedEmbed = EmbedBuilder.from(interaction.message.embeds[0])
          .setColor("#f39c12")
          .addFields({
            name: "⏳ Approved & Queued (Server Sleeping)",
            value: `Approved by ${interaction.user}\nNaka-sleep ang MC server ngayon. Kusang i-a-add ng bot si \`${targetIgn}\` pagka-wake up ng server.`,
          });

        await interaction.editReply({ embeds: [queuedEmbed], components: [] });

        if (targetUser) {
          await targetUser
            .send(
              `✅ Pasado ka na sa **ACLC BSIT SMP**! Naka-sleep ang Minecraft server—mag-join ka lang gamit ang details sa baba para gumising (~2 mins boot), tapos automatic nang ma-a-add ng bot ang IGN mong \`${targetIgn}\`!\n${serverDetailsText}`
            )
            .catch(() => {});
        }
      }

      if (interaction.channel && interaction.channel.name && interaction.channel.name.startsWith("interview-")) {
        await interaction.channel.send("✅ **Done! Auto-closing this interview channel in 10 seconds...**");
        const chToDelete = interaction.channel;
        setTimeout(() => chToDelete.delete().catch(() => {}), 10000);
      }
      return;
    }

    if (interaction.customId.startsWith("reject_wl_")) {
      await interaction.deferUpdate();
      const updatedEmbed = EmbedBuilder.from(interaction.message.embeds[0])
        .setColor("#e74c3c")
        .addFields({ name: "❌ Rejected", value: `Rejected by ${interaction.user}` });

      await interaction.editReply({ embeds: [updatedEmbed], components: [] });
      return;
    }

    if (interaction.customId === "close_ticket") {
      await interaction.reply("❌ **Ticket closed by staff. Deleting channel in 5 seconds...**");
      if (interaction.channel && typeof interaction.channel.delete === "function") {
        const chToDelete = interaction.channel;
        setTimeout(() => chToDelete.delete().catch(() => {}), 5000);
      }
      return;
    }
  }

  if (interaction.isModalSubmit() && interaction.customId.startsWith("modal_wl_")) {
    if (!interaction.guild || !interaction.member) return;
    const platform = interaction.customId.replace("modal_wl_", "");
    const rawIgn = interaction.fields.getTextInputValue("mc_ign").trim().replace(/\s+/g, "_");
    const note = interaction.fields.getTextInputValue("mc_note").trim() || "None";

    const isHousemate = interaction.member.roles.cache.some((r) => r.name === "[Housemates]");
    const memberType = isHousemate ? "💻 [Housemates] (BSIT)" : "👋 [Houseguests] (Visitor)";

    const formattedIgn = platform === "Bedrock" && !rawIgn.startsWith(".") ? `.${rawIgn}` : rawIgn;
    if (!isValidIgn(formattedIgn)) {
      return interaction.reply({
        content: "❌ Invalid Minecraft IGN format. Gumamit lang ng letters, numbers, at underscores (`_`).",
        ephemeral: true,
      });
    }

    const staffChannel = interaction.guild.channels.cache.find((c) => c.name === "whitelist-requests");
    if (staffChannel) {
      const staffEmbed = new EmbedBuilder()
        .setTitle("🆕 Bagong Whitelist Request")
        .setColor("#f1c40f")
        .addFields(
          { name: "Discord User", value: `${interaction.user} (\`${interaction.user.tag}\`)`, inline: true },
          { name: "Role", value: memberType, inline: true },
          { name: "Platform", value: platform === "Java" ? "☕ Java Edition" : "📱 Bedrock", inline: true },
          { name: "Minecraft IGN", value: `\`${formattedIgn}\``, inline: true },
          { name: "Section / Note", value: note, inline: true }
        )
        .setTimestamp();

      const staffButtons = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`interview_wl_${interaction.user.id}_${formattedIgn}`)
          .setLabel("🎤 Interview (Create Ticket)")
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId(`approve_wl_${interaction.user.id}_${formattedIgn}`)
          .setLabel("✅ Direct Approve")
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
          .setCustomId(`reject_wl_${interaction.user.id}`)
          .setLabel("❌ Reject")
          .setStyle(ButtonStyle.Danger)
      );

      await staffChannel.send({ embeds: [staffEmbed], components: [staffButtons] });
    }

    return interaction.reply({
      content: `✅ Na-submit na ang whitelist request mo para sa \`${formattedIgn}\`! Hintayin ang message o interview invite.`,
      ephemeral: true,
    });
  }
});

const healthServer = http.createServer((req, res) => {
  if (req.url === "/health" || req.url === "/") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", botReady: Boolean(client.isReady()) }));
    return;
  }
  res.writeHead(404);
  res.end();
});

healthServer.listen(PORT, "0.0.0.0", () => {
  console.log(`[Health] HTTP server listening on 0.0.0.0:${PORT}`);
});

client.login(TOKEN);