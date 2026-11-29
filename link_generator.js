#!/usr/bin/env node
'use strict';
// link_generator.js — bản JavaScript của link_generator.py (Delta Cardkey Solver)

const crypto = require('crypto');

const API = 'https://api.platoboost.net';
const UA = 'Platoboost JS Client/1.0';
const SERVICES = { android: 6, ios: 8 };

async function get_auth_link(service = 6, hwid = null) {
  if (hwid === null) {
    hwid = crypto.createHash('sha256')
      .update(String(Math.floor(Math.random() * 2 ** 32)))
      .digest('hex');
  }

  const r = await fetch(`${API}/public/start`, {
    method: 'POST',
    headers: { 'User-Agent': UA, 'Content-Type': 'application/json' },
    body: JSON.stringify({ service: service, identifier: hwid }),
    signal: AbortSignal.timeout(15000),
  });

  const data = await r.json();
  if (data.success) return data.data.url;
  throw new Error(`API error: ${data.message || 'unknown'}`);
}

async function batch_links(count = 5, service = 6, interval = 0.3) {
  const urls = [];
  for (let i = 0; i < count; i++) {
    try {
      const url = await get_auth_link(service);
      urls.push(url);
      console.log(`[${i + 1}/${count}] ${url.slice(0, 64)}...`);
    } catch (e) {
      console.error(`[${i + 1}/${count}] ERROR: ${e.message}`);
    }
    if (i < count - 1) {
      await new Promise((res) => setTimeout(res, interval * 1000));
    }
  }
  return urls;
}

if (require.main === module) {
  (async () => {
    let service = 6;
    let count = 1;
    const argv = process.argv.slice(2);
    if (argv.length >= 1) {
      const arg = argv[0].toLowerCase();
      if (arg in SERVICES) service = SERVICES[arg];
      else {
        const n = parseInt(arg, 10);
        if (Number.isNaN(n)) {
          console.error(`用法: node ${process.argv[1]} [android|ios] [数量]`);
          process.exit(1);
        }
        count = n;
      }
    }
    if (argv.length >= 2) {
      const n = parseInt(argv[1], 10);
      if (!Number.isNaN(n)) count = n;
    }
    for (const url of await batch_links(count, service)) console.log(url);
  })();
}

module.exports = { get_auth_link, batch_links, SERVICES };
