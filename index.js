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

// Safe Environment Variable Validation
const TOKEN = process.env.DISCORD_TOKEN ? process.env.DISCORD_TOKEN.trim() : "";
const MERLION_SERVER_ID = process.env.MERLION_SERVER_ID ? process.env.MERLION_SERVER_ID.trim() : "";
const MERLION_MM_SESSION = process.env.MERLION_MM_SESSION ? process.env.MERLION_MM_SESSION.trim() : "";

if (!TOKEN || !MERLION_SERVER_ID || !MERLION_MM_SESSION) {
  console.error("[Fatal Error] Missing required environment variables (DISCORD_TOKEN, MERLION_SERVER_ID, or MERLION_MM_SESSION).");
  process.exit(1);
}

// Render / HTTP Health Server Config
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
  approved[userId] = {
    ign,
    staffTag,
    approvedAt: new Date().toISOString(),
  };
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
    attempts[userId] = {
      ign,
      platform,
      attemptedAt: new Date().toISOString(),
    };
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
        .edit(everyoneRole.id, {
          ViewChannel: true,
          ReadMessageHistory: true,
          SendMessages: false,
        })
        .catch((err) => console.error(`[Perm Error #rules @everyone]`, err.message));

      if (unverifiedRole) {
        await channel.permissionOverwrites
          .edit(unverifiedRole.id, {
            ViewChannel: true,
            ReadMessageHistory: true,
            SendMessages: false,
          })
          .catch((err) => console.error(`[Perm Error #rules Unverified]`, err.message));
      }

      if (verifiedRole) {
        await channel.permissionOverwrites
          .edit(verifiedRole.id, {
            ViewChannel: true,
            ReadMessageHistory: true,
            SendMessages: false,
          })
          .catch((err) => console.error(`[Perm Error #rules Verified]`, err.message));
      }

      continue;
    }

    if (lowerName.includes("portal")) {
      await channel.permissionOverwrites
        .edit(everyone