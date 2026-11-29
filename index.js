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

require("dotenv").config({ path: path.join(__dirname, ".env") });

const TOKEN = process.env.DISCORD_TOKEN ? process.env.DISCORD_TOKEN.trim() : "";
const MERLION_SERVER_ID = process.env.MERLION_SERVER_ID ? process.env.MERLION_SERVER_ID.trim() : "";
const MERLION_MM_SESSION = process.env.MERLION_MM_SESSION ? process.env.MERLION_MM_SESSION.trim() : "";

if (!TOKEN || !MERLION_SERVER_ID || !MERLION_MM_SESSION) {
  console.error("[Fatal Error] Missing required environment variables.");
  process.exit(1);
}

const PORT = Number(process.env.PORT) || 8080;

const CF_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  "Accept": "application/json, text/plain, */*",
  "Referer": `https://merlionmchost.xyz/dashboard/servers/${MERLION_SERVER_ID}`,
  "Cookie": `mm_consent=essential; mm_session=${MERLION_MM_SESSION}`,
};

const MC_JAVA_IP = "aclcbsitsmp.mrlmc.xyz";
const MC_BEDROCK_IP = "aclcbsitsmp.mrlmc.xyz";
const MC_BEDROCK_PORT = "19468";

const QUEUE_FILE = path.join(__dirname, "pending_whitelist.json");
const STATUS_FILE = path.join(__dirname, "status_message.json");
const APPROVED_FILE = path.join(__dirname, "approved_whitelist.json");
const ATTEMPTS_FILE = path.join(__dirname, "whitelist_attempts.json");

const IGN_REGEX = /^\.?[A-Za-z0-9_]{1,19}$/;
const DISCORD_ID_REGEX = /^\d{17,20}$/;

let isSyncing = false;

function isValidIgn(ign) {
  return typeof ign === "string" && IGN_REGEX.test(ign);
}

function formatNicknameWithIgn(baseName, ign) {
  const suffix = ` (${ign})`;
  const maxBaseLen = Math.max(1, 32 - suffix.length);
  const cleanBase = (baseName || "Player").trim().slice(0, maxBaseLen);
  return `${cleanBase}${suffix}`;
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

function recordApprovedUser(userId, ign, staffTag) {
  if (!DISCORD_ID_REGEX.test(userId) || !isValidIgn(ign)) return;
  const approved = loadJson(APPROVED_FILE, {});
  approved[userId] = { ign, staffTag, approvedAt: new Date().toISOString() };
  saveJson(APPROVED_FILE, approved);
}

function getApprovedRecord(userId) {
  const approved = loadJson(APPROVED_FILE, {});
  return approved[userId] || null;
}

function hasSubmittedAttempt(userId) {
  const attempts = loadJson(ATTEMPTS_FILE, {});
  return Boolean(attempts[userId]);
}

function recordWhitelistAttempt(userId, ign, platform) {
  if (!DISCORD_ID_REGEX.test(userId)) return;
  const attempts = loadJson(ATTEMPTS_FILE, {});
  if (!attempts[userId]) {
    attempts[userId] = { ign, platform, attemptedAt: new Date().toISOString() };
    saveJson(ATTEMPTS_FILE, attempts);
  }
}

function addToQueue(userId, ign, staffTag, staffMention = null, logChannelId = null, logMessageId = null) {
  if (!DISCORD_ID_REGEX.test(userId) || !isValidIgn(ign)) return;
  const queue = loadJson(QUEUE_FILE, []);
  const existingIndex = queue.findIndex((item) => item.ign.toLowerCase() === ign.toLowerCase());
  const entry = {
    userId,
    ign,
    staffTag,
    staffMention: staffMention || staffTag,
    logChannelId,
    logMessageId,
    addedAt: new Date().toISOString(),
  };

  if (existingIndex >= 0) {
    queue[existingIndex] = { ...queue[existingIndex], ...entry };
  } else {
    queue.push(entry);
  }
  saveJson(QUEUE_FILE, queue);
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

async function applyVerificationPermissions(guild) {
  if (!guild) return;

  const everyoneRole = guild.roles.everyone;
  const unverifiedRole = guild.roles.cache.find((r) => r.name === "Unverified");
  const verifiedRole = guild.roles.cache.find((r) => r.name === "Verified");
  const housematesRole = guild.roles.cache.find((r) => r.name === "[Housemates]");
  const houseguestsRole = guild.roles.cache.find((r) => r.name === "[Houseguests]");
  const staffRole = guild.roles.cache.find((r) => r.name === "[House Staff]");

  const portalUnlockedRoles = [housematesRole, houseguestsRole, staffRole].filter(Boolean);

  for (const [, channel] of guild.channels.cache) {
    if (
      channel.type !== ChannelType.GuildText &&
      channel.type !== ChannelType.GuildVoice &&
      channel.type !== ChannelType.GuildAnnouncement &&
      channel.type !== ChannelType.GuildForum
    ) {
      continue;
    }

    const lowerName = channel.name.toLowerCase();
    const parentName = channel.parent?.name?.toLowerCase() || "";

    if (
      lowerName === "whitelist-requests" ||
      lowerName.startsWith("interview-") ||
      lowerName.startsWith("support-") ||
      parentName.includes("staff") ||
      parentName.includes("admin") ||
      parentName.includes("mod")
    ) {
      continue;
    }

    if (lowerName.includes("rules")) {
      await channel.permissionOverwrites
        .edit(everyoneRole.id, { ViewChannel: true, ReadMessageHistory: true, SendMessages: false })
        .catch(() => {});
      if (unverifiedRole) {
        await channel.permissionOverwrites
          .edit(unverifiedRole.id, { ViewChannel: true, ReadMessageHistory: true, SendMessages: false })
          .catch(() => {});
      }
      if (verifiedRole) {
        await channel.permissionOverwrites
          .edit(verifiedRole.id, { ViewChannel: true, ReadMessageHistory: true, SendMessages: false })
          .catch(() => {});
      }
      continue;
    }

    if (lowerName.includes("portal")) {
      await channel.permissionOverwrites.edit(everyoneRole.id, { ViewChannel: false }).catch(() => {});
      if (unverifiedRole) {
        await channel.permissionOverwrites.edit(unverifiedRole.id, { ViewChannel: false }).catch(() => {});
      }
      if (verifiedRole) {
        await channel.permissionOverwrites
          .edit(verifiedRole.id, { ViewChannel: true, ReadMessageHistory: true, SendMessages: false })
          .catch(() => {});
      }
      continue;
    }

    await channel.permissionOverwrites.edit(everyoneRole.id, { ViewChannel: false }).catch(() => {});
    if (unverifiedRole) {
      await channel.permissionOverwrites.edit(unverifiedRole.id, { ViewChannel: false }).catch(() => {});
    }
    if (verifiedRole) {
      await channel.permissionOverwrites.edit(verifiedRole.id, { ViewChannel: false }).catch(() => {});
    }

    for (const role of portalUnlockedRoles) {
      await channel.permissionOverwrites.edit(role.id, { ViewChannel: true }).catch(() => {});
    }
  }
}

function openMerlionConsoleSocket() {
  return new WebSocket(
    `wss://merlionmchost.xyz/api/servers/${MERLION_SERVER_ID}/console`,
    {
      headers: { ...CF_HEADERS, "Origin": "https://merlionmchost.xyz" },
    }
  );
}

function sendMerlionConsoleCommand(commandStr) {
  return new Promise((resolve, reject) => {
    let ws;
    try {
      ws = openMerlionConsoleSocket();
    } catch (err) {
      return reject(err);
    }

    const timeout = setTimeout(() => {
      try { ws.close(); } catch {}
      reject(new Error("WebSocket console timeout"));
    }, 6000);

    ws.on("open", () => {
      try {
        ws.send(JSON.stringify({ command: commandStr }));
      } catch (err) {
        clearTimeout(timeout);
        try { ws.close(); } catch {}
        reject(err);
      }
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
      try { ws.close(); } catch {}
      reject(err);
    });
  });
}

function fetchPlayersFromConsole() {
  return new Promise((resolve) => {
    let ws;
    try {
      ws = openMerlionConsoleSocket();
    } catch {
      return resolve(null);
    }

    const finish = (result) => {
      try { ws.close(); } catch {}
      resolve(result);
    };

    const timeout = setTimeout(() => finish(null), 4000);

    ws.on("open", () => {
      try {
        ws.send(JSON.stringify({ command: "list" }));
      } catch {
        clearTimeout(timeout);
        finish(null);
      }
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

      const match =
        text.match(/(?:There are|online)[:\s]*(\d+)(?:.*?max of|\/)[^\d]*(\d+)[^:]*:\s*(.*)$/i) ||
        text.match(/(\d+)\s*\/\s*(\d+).*?:\s*(.*)$/i) ||
        text.match(/There are (\d+) of a max of (\d+) players online:\s*(.*)$/i);

      if (match) {
        clearTimeout(timeout);
        const onlineCount = Number(match[1]) || 0;
        const maxPlayers = Number(match[2]) || 20;
        const rawNames = match[3] ? match[3].trim() : "";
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

async function fetchMerlionServerStatus() {
  try {
    const res = await fetch(`https://merlionmchost.xyz/api/servers/${MERLION_SERVER_ID}`, {
      headers: CF_HEADERS,
    });

    if (!res.ok) {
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
  } catch {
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
          const mcResponse = await sendMerlionConsoleCommand(`whitelist add ${item.ign}`);

          if (item.logChannelId && item.logMessageId) {
            try {
              const logChannel = await client.channels.fetch(item.logChannelId);
              if (logChannel && logChannel.messages) {
                const logMsg = await logChannel.messages.fetch(item.logMessageId);
                if (logMsg && logMsg.embeds.length > 0) {
                  const baseEmbed = EmbedBuilder.from(logMsg.embeds[0]).setColor("#2ecc71");
                  const existingFields = baseEmbed.data.fields || [];
                  const filteredFields = existingFields.filter(
                    (f) => !f.name.includes("Approved & Queued") && !f.name.includes("Approved & Whitelisted")
                  );
                  baseEmbed.setFields(
                    ...filteredFields,
                    {
                      name: "✅ Approved & Whitelisted",
                      value: `Approved by ${item.staffMention || item.staffTag}\nConsole Reply: \`${mcResponse}\``,
                    }
                  );
                  await logMsg.edit({ embeds: [baseEmbed], components: [] });
                }
              }
            } catch {}
          }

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
          await channel.setName(targetChannelName).catch(() => {});
        }
        if (channel && channel.messages) {
          const msg = await channel.messages.fetch(statusInfo.messageId);
          await msg.edit({ embeds: [buildStatusEmbed(isOnline, onlineCount, maxPlayers, playerList)] });
        }
      } catch {}
    }
  } finally {
    isSyncing = false;
  }
}

setInterval(syncServerAndQueue, 30000);

client.once("ready", async () => {
  console.log(`Logged in as ${client.user.tag}`);
  const commands = [
    new SlashCommandBuilder().setName("setup-whitelist").setDescription("Setup whitelist").setDefaultMemberPermissions(PermissionsBitField.Flags.Administrator).toJSON(),
    new SlashCommandBuilder().setName("update-rules").setDescription("Update rules").setDefaultMemberPermissions(PermissionsBitField.Flags.Administrator).toJSON(),
    new SlashCommandBuilder().setName("setup-status").setDescription("Setup status").setDefaultMemberPermissions(PermissionsBitField.Flags.Administrator).toJSON(),
    new SlashCommandBuilder().setName("setup-support").setDescription("Setup support").setDefaultMemberPermissions(PermissionsBitField.Flags.Administrator).toJSON(),
    new SlashCommandBuilder().setName("setup-permissions").setDescription("Setup permissions").setDefaultMemberPermissions(PermissionsBitField.Flags.Administrator).toJSON(),
  ];

  const rest = new REST({ version: "10" }).setToken(TOKEN);
  await rest.put(Routes.applicationCommands(client.user.id), { body: commands });
  syncServerAndQueue();
});

client.on("guildMemberAdd", async (member) => {
  const unverifiedRole = member.guild.roles.cache.find((r) => r.name === "Unverified");
  if (unverifiedRole) {
    await member.roles.add(unverifiedRole).catch(() => {});
  }
});

client.on("interactionCreate", async (interaction) => {
  if (interaction.isChatInputCommand() && interaction.commandName === "setup-permissions") {
    if (!interaction.guild) return;
    await interaction.deferReply({ ephemeral: true });
    await applyVerificationPermissions(interaction.guild);
    return interaction.editReply("✅ Na-update na ang channel permissions.");
  }

  if (interaction.isChatInputCommand() && interaction.commandName === "update-rules") {
    if (!interaction.guild) return;
    await interaction.deferReply({ ephemeral: true });
    const rulesChannel = interaction.guild.channels.cache.find(
      (c) => c.name.includes("rules") && !c.name.includes("staff")
    );
    if (!rulesChannel) return interaction.editReply("❌ Hindi mahanap ang `#rules` channel.");
    await applyVerificationPermissions(interaction.guild);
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
    await applyVerificationPermissions(guild);
    syncServerAndQueue();
    return interaction.editReply(`✅ Ready na ang ${statusChannel}!`);
  }

  if (interaction.isChatInputCommand() && interaction.commandName === "setup-support") {
    if (!interaction.guild) return;
    await interaction.deferReply({ ephemeral: true });
    const guild = interaction.guild;
    const importantCategory = guild.channels.cache.find(
      (c) => c.type === ChannelType.GuildCategory && c.name.toLowerCase().includes("important")
    );
    let supportChannel = guild.channels.cache.find((c) => c.name === "support");
    if (!supportChannel) {
      supportChannel = await guild.channels.create({
        name: "support",
        type: ChannelType.GuildText,
        parent: importantCategory?.id || null,
      });
    }
    const supportEmbed = new EmbedBuilder()
      .setTitle("🎫 Support & Help Desk — ACLC BSIT SMP")
      .setDescription("May tanong o problema? I-click ang button sa ibaba.")
      .setColor("#5865F2");
    const supportRow = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId("btn_open_ticket").setLabel("🎫 Open Support Ticket").setStyle(ButtonStyle.Primary)
    );
    await supportChannel.send({ embeds: [supportEmbed], components: [supportRow] });
    await applyVerificationPermissions(guild);
    return interaction.editReply(`✅ Ready na ang ${supportChannel}!`);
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

    await whitelistChannel.permissionOverwrites.set([
      { id: guild.roles.everyone.id, deny: [PermissionsBitField.Flags.ViewChannel, PermissionsBitField.Flags.SendMessages] },
      { id: housematesRole.id, allow: [PermissionsBitField.Flags.ViewChannel, PermissionsBitField.Flags.ReadMessageHistory] },
      { id: houseguestsRole.id, allow: [PermissionsBitField.Flags.ViewChannel, PermissionsBitField.Flags.ReadMessageHistory] },
    ]);

    const wlEmbed = new EmbedBuilder()
      .setTitle("Minecraft Whitelist Registration ⛏️📋")
      .setDescription("Piliin ang platform na gamit mo sa baba at i-type ang iyong exact Minecraft IGN:")
      .setColor("#f1c40f");

    const wlRow = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId("wl_java").setLabel("☕ Java Edition").setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId("wl_bedrock").setLabel("📱 Bedrock / PE / Console").setStyle(ButtonStyle.Primary)
    );

    await whitelistChannel.send({ embeds: [wlEmbed], components: [wlRow] });
    await applyVerificationPermissions(guild);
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
      await interaction.deferReply({ ephemeral: true });
      if (verifiedRole) await member.roles.add(verifiedRole).catch(() => {});
      if (unverifiedRole) await member.roles.remove(unverifiedRole).catch(() => {});
      return interaction.editReply({ content: "✅ Verified ka na! Punta ka na sa **#portal** para pumili ng role." });
    }

    if (interaction.customId === "btn_housemate") {
      await interaction.deferReply({ ephemeral: true });
      try {
        if (housematesRole && !member.roles.cache.has(housematesRole.id)) await member.roles.add(housematesRole);
        if (houseguestsRole && member.roles.cache.has(houseguestsRole.id)) await member.roles.remove(houseguestsRole);
        return interaction.editReply({ content: "💻 Welcome sa Bahay ni Kuya, **[Housemate]**!" });
      } catch {
        return interaction.editReply({ content: "❌ May error sa pag-assign ng role." });
      }
    }

    if (interaction.customId === "btn_houseguest") {
      await interaction.deferReply({ ephemeral: true });
      try {
        if (houseguestsRole && !member.roles.cache.has(houseguestsRole.id)) await member.roles.add(houseguestsRole);
        if (housematesRole && member.roles.cache.has(housematesRole.id)) await member.roles.remove(housematesRole);
        return interaction.editReply({ content: "👋 Welcome sa Bahay ni Kuya, **[Houseguest]**!" });
      } catch {
        return interaction.editReply({ content: "❌ May error sa pag-assign ng role." });
      }
    }

    if (interaction.customId === "btn_open_ticket") {
      const modal = new ModalBuilder().setCustomId("modal_support_ticket").setTitle("Open a Support Ticket");
      modal.addComponents(
        new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId("ticket_reason").setLabel("Subject").setStyle(TextInputStyle.Short).setRequired(true)),
        new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId("ticket_details").setLabel("Details").setStyle(TextInputStyle.Paragraph).setRequired(true))
      );
      return interaction.showModal(modal);
    }

    if (interaction.customId === "close_support_ticket") {
      await interaction.deferReply({ ephemeral: true });
      await interaction.editReply("🔒 **Support ticket closed. Deleting in 5s...**");
      setTimeout(() => interaction.channel?.delete().catch(() => {}), 5000);
      return;
    }

    if (interaction.customId === "wl_java" || interaction.customId === "wl_bedrock") {
      const approvedRecord = getApprovedRecord(interaction.user.id);
      if (approvedRecord) {
        return interaction.reply({ content: `⛔ Approved ka na dati para sa IGN na \`${approvedRecord.ign}\`.`, ephemeral: true });
      }
      if (hasSubmittedAttempt(interaction.user.id)) {
        return interaction.reply({ content: "⛔ 1 whitelist attempt lang ang allowed.", ephemeral: true });
      }
      const platform = interaction.customId === "wl_java" ? "Java" : "Bedrock";
      const modal = new ModalBuilder().setCustomId(`modal_wl_${platform}`).setTitle(`Whitelist Request (${platform})`);
      modal.addComponents(
        new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId("mc_ign").setLabel("Minecraft IGN").setStyle(TextInputStyle.Short).setRequired(true)),
        new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId("mc_note").setLabel("Section / Note").setStyle(TextInputStyle.Short).setRequired(true))
      );
      return interaction.showModal(modal);
    }

    if (interaction.customId.startsWith("approve_wl_")) {
      await interaction.deferReply({ ephemeral: true });
      const [, , userId, ...ignParts] = interaction.customId.split("_");
      const targetIgn = ignParts.join("_");
      recordApprovedUser(userId, targetIgn, interaction.user.tag);
      try {
        await sendMerlionConsoleCommand(`whitelist add ${targetIgn}`);
        await interaction.editReply(`✅ Approved and whitelisted \`${targetIgn}\`!`);
      } catch {
        addToQueue(userId, targetIgn, interaction.user.tag);
        await interaction.editReply(`⏳ Approved & queued \`${targetIgn}\` (server is sleeping).`);
      }
      return;
    }

    if (interaction.customId.startsWith("reject_wl_")) {
      await interaction.deferReply({ ephemeral: true });
      await interaction.editReply("❌ Whitelist request rejected.");
      return;
    }
  }

  if (interaction.isModalSubmit() && interaction.customId === "modal_support_ticket") {
    if (!interaction.guild || !interaction.member) return;
    await interaction.deferReply({ ephemeral: true });
    const reason = interaction.fields.getTextInputValue("ticket_reason");
    const details = interaction.fields.getTextInputValue("ticket_details");
    const ticketChannel = await interaction.guild.channels.create({
      name: `support-${interaction.user.username.slice(0, 10)}`,
      type: ChannelType.GuildText,
      topic: `Support ticket | owner:${interaction.user.id}`,
    });
    await ticketChannel.send(`Ticket from ${interaction.user}: **${reason}**\n${details}`);
    return interaction.editReply(`✅ Nagawa na ang support ticket mo: ${ticketChannel}`);
  }

  if (interaction.isModalSubmit() && interaction.customId.startsWith("modal_wl_")) {
    if (!interaction.guild || !interaction.member) return;
    await interaction.deferReply({ ephemeral: true });
    const platform = interaction.customId.replace("modal_wl_", "");
    const rawIgn = interaction.fields.getTextInputValue("mc_ign").trim().replace(/\s+/g, "_");
    const note = interaction.fields.getTextInputValue("mc_note").trim() || "None";
    const formattedIgn = platform === "Bedrock" && !rawIgn.startsWith(".") ? `.${rawIgn}` : rawIgn;

    recordWhitelistAttempt(interaction.user.id, formattedIgn, platform);
    const staffChannel = interaction.guild.channels.cache.find((c) => c.name === "whitelist-requests");
    if (staffChannel) {
      const staffEmbed = new EmbedBuilder()
        .setTitle("🆕 Bagong Whitelist Request")
        .addFields(
          { name: "User", value: `${interaction.user}`, inline: true },
          { name: "IGN", value: `\`${formattedIgn}\``, inline: true },
          { name: "Note", value: note, inline: true }
        );
      const staffButtons = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`approve_wl_${interaction.user.id}_${formattedIgn}`).setLabel("✅ Approve").setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`reject_wl_${interaction.user.id}`).setLabel("❌ Reject").setStyle(ButtonStyle.Danger)
      );
      await staffChannel.send({ embeds: [staffEmbed], components: [staffButtons] });
    }
    return interaction.editReply(`✅ Na-submit na ang whitelist request mo para sa \`${formattedIgn}\`!`);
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

console.log("[Bot] Attempting to log in to Discord...");
client.login(TOKEN).catch((err) => {
  console.error("[Fatal Error] Failed to login to Discord:", err);
});