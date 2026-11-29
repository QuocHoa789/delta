#!/usr/bin/env node
'use strict';
// Delta Key Bot — Discord bot dùng bộ giải Delta Cardkey (các file JS trong repo này)
// Đặt token vào file .env (xem .env.example) rồi chạy: node index.js
// Lệnh: /bypass url:<link>  : giải link auth.platorelay -> trả key
//       /genkey [số lượng] [android|ios] : tự sinh link test

require('dotenv').config();

const {
  Client, GatewayIntentBits, REST, Routes,
  SlashCommandBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder,
  ContainerBuilder, SeparatorBuilder, SeparatorSpacingSize, MessageFlags,
} = require('discord.js');
const { solve_chain } = require('./main');
const { extract_ticket, MIN_TICKET_LEN, start_version_watcher } = require('./auth_client');
const LG = require('./link_generator');

const TOKEN = process.env.DISCORD_TOKEN;
const CLIENT_ID = process.env.CLIENT_ID; // Application ID của bot

// Chỉ 2 owner này được dùng /genkey
const OWNER_IDS = new Set(['1188496254464970872', '1486380909736366120']);

if (!TOKEN || !CLIENT_ID) {
  console.error('Thiếu DISCORD_TOKEN hoặc CLIENT_ID. Tạo file .env theo mẫu .env.example, hoặc:');
  console.error('Chạy kiểu: DISCORD_TOKEN=xxx CLIENT_ID=yyy node index.js');
  process.exit(1);
}

// Cache kết quả trong bộ nhớ: 1 link chỉ giải 1 lần trong phiên chạy
const cache = new Map(); // ticket -> { key, ts }
const CACHE_TTL = 24 * 3600 * 1000;
// Chống giải trùng khi nhiều người hỏi cùng lúc: ticket đang chạy -> Promise chung
const inflight = new Map();

async function get_key(ticket) {
  const hit = cache.get(ticket);
  if (hit && Date.now() - hit.ts < CACHE_TTL) return { key: hit.key, cached: true, error: null, took: 0, ts: hit.ts };

  if (inflight.has(ticket)) return inflight.get(ticket);

  const p = (async () => {
    const t0 = Date.now();
    try {
      const [key] = await solve_chain(ticket, false, 3);
      const took = (Date.now() - t0) / 1000;
      let ts = null;
      if (key) { ts = Date.now(); cache.set(ticket, { key, ts }); }
      return { key, cached: false, error: key ? null : 'không lấy được key (link hết hạn hoặc không hợp lệ)', took, ts };
    } catch (e) {
      return { key: null, cached: false, error: `lỗi khi giải: ${e.message || e}`, took: (Date.now() - t0) / 1000 };
    } finally {
      inflight.delete(ticket);
    }
  })();
  inflight.set(ticket, p);
  return p;
}

const commands = [
  new SlashCommandBuilder()
    .setName('bypass')
    .setDescription('Giải link Delta (auth.platorelay) lấy key')
    .addStringOption((o) => o
      .setName('url')
      .setDescription('Link auth.platorelay.com/a?d=... hoặc ticket thô')
      .setRequired(true)),
  new SlashCommandBuilder()
    .setName('genkey')
    .setDescription('Tạo link test qua Platoboost')
    .addIntegerOption((o) => o
      .setName('so_luong')
      .setDescription('Số link cần tạo (1-10)')
      .setMinValue(1).setMaxValue(10))
    .addStringOption((o) => o
      .setName('thiet_bi')
      .setDescription('Loại thiết bị')
      .addChoices(
        { name: 'android', value: 'android' },
        { name: 'ios', value: 'ios' },
      )),
].map((c) => c.toJSON());

const client = new Client({ intents: [GatewayIntentBits.Guilds] });

client.once('ready', async () => {
  console.log(`Đã đăng nhập: ${client.user.tag}`);
  start_version_watcher(); // theo dõi version upstream như server.js
  const rest = new REST().setToken(TOKEN);
  try {
    await rest.put(Routes.applicationCommands(CLIENT_ID), { body: commands });
    console.log('Đã đăng ký slash commands.');
  } catch (e) {
    console.error('Đăng ký commands lỗi:', e.message);
  }
});

client.on('interactionCreate', async (it) => {
  if (!it.isChatInputCommand()) return;

  try {
    if (it.commandName === 'bypass') {
      await it.deferReply();
      const raw = it.options.getString('url', true);
      const ticket = extract_ticket(raw);

      if (ticket.length < MIN_TICKET_LEN) {
        return it.editReply(`Link không hợp lệ (ticket quá ngắn, cần tối thiểu ${MIN_TICKET_LEN} ký tự).`);
      }

      const { key, cached, error, took, ts } = await get_key(ticket);
      if (key) {
        const tookTxt = `${(cached ? 0 : took).toFixed(2)}s`;
        const rem = Math.max(0, CACHE_TTL - (Date.now() - (ts || Date.now())));
        const remTxt = `${Math.floor(rem / 3600000)}h${Math.floor((rem % 3600000) / 60000)}m`;

        // Components V2: khung container viền xanh, nút nằm TRONG khung như ảnh mẫu
        const sep = () => new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true);
        const container = new ContainerBuilder()
          .setAccentColor(0x22c55e)
          .addTextDisplayComponents((t) => t.setContent(`## <a:load:1576473623240384513> Bypass Success`))
          .addSeparatorComponents(sep)
          .addTextDisplayComponents((t) => t.setContent('Your key has been retrieved. Copy it and input it into the application.'))
          .addSeparatorComponents(sep)
          .addTextDisplayComponents((t) => t.setContent(`\`${key}\``))
          .addSeparatorComponents(sep)
          .addActionRowComponents(new ActionRowBuilder().addComponents(
            new ButtonBuilder().setStyle(ButtonStyle.Primary).setLabel('\u{1F4CB} Result').setCustomId(`copy:${key}`),
            new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('\u{1F310} Join Server Support').setURL('https://discord.gg/pnKppYf8BP'),
          ))
          .addSeparatorComponents(sep)
          .addTextDisplayComponents((t) => t.setContent(`-# Requested by ${it.user.username} \u2022 \u23F1 ${tookTxt} \u2022 \u23F0 ${remTxt}`));
        return it.editReply({ components: [container], flags: MessageFlags.IsComponentsV2 });
      }
      const failEmbed = new EmbedBuilder()
        .setColor(0xef4444)
        .setTitle('Bypass Failed')
        .setDescription(`\`${error}\``);
      return it.editReply({ embeds: [failEmbed] });
    }

    if (it.commandName === 'genkey' && !OWNER_IDS.has(it.user.id)) {
      return it.reply({ content: 'You do not have permission to use this command.', ephemeral: true });
    }
    if (it.commandName === 'genkey') {
      await it.deferReply();
      const count = it.options.getInteger('so_luong') ?? 1;
      const device = it.options.getString('thiet_bi') ?? 'android';
      const service = LG.SERVICES[device] ?? 6;
      const urls = await LG.batch_links(count, service);
      if (urls.length === 0) return it.editReply('Tạo link thất bại, thử lại sau.');
      return it.editReply(`Đã tạo ${urls.length} link (${device}):\n${urls.join('\n')}`);
    }
  } catch (e) {
    console.error(e);
    const msg = { content: `Có lỗi xảy ra: ${e.message || e}` };
    try {
      if (it.deferred || it.replied) await it.editReply(msg);
      else await it.reply(msg);
    } catch (e2) { /* bỏ qua */ }
  }
});

// Nút "Copy key" hiển thị key trong ephemeral để dễ copy
client.on('interactionCreate', async (it) => {
  if (!it.isButton()) return;
  if (!it.customId.startsWith('copy:')) return;
  const key = it.customId.slice(5);
  return it.reply({ content: `\`${key}\``, ephemeral: true });
});

client.login(TOKEN);

// Khi chạy trên Render như một Web Service, cần lắng nghe $PORT để Render không coi service là chết.
// Token/client id lấy từ tab Environment trên dashboard Render, không cần file .env.
if (process.env.PORT) {
  const http = require('http');
  http.createServer((_, res) => { res.writeHead(200); res.end('ok'); }).listen(process.env.PORT);
  console.log('health server on port', process.env.PORT);
}
