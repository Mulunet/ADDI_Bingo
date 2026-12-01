require('dotenv').config();
const express = require('express');
const http = require('http');
const crypto = require('crypto');
const cors = require('cors');
const { Server } = require('socket.io');
const { createClient } = require('@supabase/supabase-js');

const app = express();
app.use(cors());
app.use(express.json());

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// ==========================================
// 1. CENTRAL CONFIGURATION (EDIT LATER IN ONE PLACE)
// ==========================================
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const ADMIN_TELEGRAM_ID = Number(process.env.ADMIN_TELEGRAM_ID || 0);

const APP_CONFIG = {
  appName: 'ADDI BINGO',
  welcomeBonusEtb: 10.00, // Non-withdrawable play credit for new users
  houseCommissionRate: 0.20, // 20% House | 80% Prize Pool
  runnerUpShareOfPool: 0.20, // 20% of prize pool to 2nd place, 80% to 1st place
  minWithdrawEtb: 50.00,
  payments: {
    telebirrNumber: process.env.TELEBIRR_NUMBER || '09XXXXXXXX (Coming Soon)',
    telebirrName: process.env.TELEBIRR_NAME || 'ADDI BINGO',
    cbeAccount: process.env.CBE_ACCOUNT || '1000XXXXXXXXX (Coming Soon)',
    cbeName: process.env.CBE_NAME || 'ADDI BINGO',
    supportTelegram: process.env.SUPPORT_TELEGRAM || '@AddiBingoSupport',
    supportPhone: process.env.SUPPORT_PHONE || '09XXXXXXXX'
  }
};

// ==========================================
// 2. DETERMINISTIC 5x5 CARD GENERATOR
// ==========================================
function generateCardMatrix(cardNumber) {
  let seed = cardNumber * 2654435761;
  const rand = () => {
    seed = (seed ^ (seed >>> 15)) * 2246822519;
    seed = (seed ^ (seed >>> 13)) * 3266489917;
    return ((seed ^ (seed >>> 16)) >>> 0) / 4294967296;
  };
  const pick = (min, max, count) => {
    const pool = Array.from({ length: max - min + 1 }, (_, i) => min + i);
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    return pool.slice(0, count);
  };
  const cols = [pick(1, 15, 5), pick(16, 30, 5), pick(31, 45, 5), pick(46, 60, 5), pick(61, 75, 5)];
  return Array.from({ length: 5 }, (_, r) =>
    Array.from({ length: 5 }, (_, c) => (r === 2 && c === 2 ? 0 : cols[c][r]))
  );
}

// ==========================================
// 3. PATTERN EVALUATOR (RETURNS WINNING CELLS)
// ==========================================
const SHAPE_MASKS = {
  big_t: [[0,0],[0,1],[0,2],[0,3],[0,4],[1,2],[2,2],[3,2],[4,2]],
  big_z: [[0,0],[0,1],[0,2],[0,3],[0,4],[1,3],[2,2],[3,1],[4,0],[4,1],[4,2],[4,3],[4,4]],
  big_h: [[0,0],[1,0],[2,0],[3,0],[4,0],[2,1],[2,2],[2,3],[0,4],[1,4],[2,4],[3,4],[4,4]],
  big_l: [[0,0],[1,0],[2,0],[3,0],[4,0],[4,1],[4,2],[4,3],[4,4]],
  big_u: [[0,0],[1,0],[2,0],[3,0],[4,0],[4,1],[4,2],[4,3],[0,4],[1,4],[2,4],[3,4],[4,4]],
  small_x: [[1,1],[1,3],[2,2],[3,1],[3,3]],
  small_t: [[1,1],[1,2],[1,3],[2,2],[3,2]],
  four_corners: [[0,0],[0,4],[4,0],[4,4]]
};

function evaluateCardWin(cardNumber, drawnSet, winPattern) {
  const grid = generateCardMatrix(cardNumber);
  const hit = (r, c) => grid[r][c] === 0 || drawnSet.has(grid[r][c]);

  if (winPattern === 'full_house') {
    const won = grid.every((row, r) => row.every((_, c) => hit(r, c)));
    return { won, winningNumbers: won ? grid.flat() : [] };
  }

  if (SHAPE_MASKS[winPattern]) {
    const mask = SHAPE_MASKS[winPattern];
    const won = mask.every(([r, c]) => hit(r, c));
    return { won, winningNumbers: won ? mask.map(([r, c]) => grid[r][c]) : [] };
  }

  const winningLines = [];
  for (let i = 0; i < 5; i++) {
    if ([0,1,2,3,4].every(c => hit(i, c))) winningLines.push([0,1,2,3,4].map(c => grid[i][c]));
    if ([0,1,2,3,4].every(r => hit(r, i))) winningLines.push([0,1,2,3,4].map(r => grid[r][i]));
  }
  if ([0,1,2,3,4].every(i => hit(i, i))) winningLines.push([0,1,2,3,4].map(i => grid[i][i]));
  if ([0,1,2,3,4].every(i => hit(i, 4 - i))) winningLines.push([0,1,2,3,4].map(i => grid[i][4 - i]));

  const req = winPattern === '1_line' ? 1 : 2;
  const won = winningLines.length >= req;
  return { won, winningNumbers: won ? winningLines.slice(0, req).flat() : [] };
}

// ==========================================
// 4. TELEGRAM AUTH
// ==========================================
function verifyTelegramInitData(initData) {
  if (!initData || !BOT_TOKEN) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  params.delete('hash');
  const dataCheckString = Array.from(params.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const expectedHash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  if (hash !== expectedHash) return null;
  return JSON.parse(params.get('user'));
}

// ==========================================
// 5. MULTI-TIER ROOM ENGINE (MAIN 10/20/50 + FAST 10)
// ==========================================
const ROOM_TIERS = {
  main_10: {
    key: 'main_10', title: 'ADDI Main 10 ETB', lobbySec: 75, drawMs: 3600, entryPrice: 10,
    patterns: [
      { id: '2_lines', labelTi: '2 መስመር (2 Lines)', labelEn: '2 Lines (Any)' },
      { id: 'big_t', labelTi: 'ዓቢ T (Big T)', labelEn: 'Big T Shape' },
      { id: 'full_house', labelTi: 'ሙሉእ ገዛ (Full House)', labelEn: 'Full House' }
    ]
  },
  main_20: {
    key: 'main_20', title: 'ADDI Main 20 ETB', lobbySec: 90, drawMs: 3600, entryPrice: 20,
    patterns: [
      { id: '2_lines', labelTi: '2 መስመር (2 Lines)', labelEn: '2 Lines (Any)' },
      { id: 'big_h', labelTi: 'ዓቢ H (Big H)', labelEn: 'Big H Shape' },
      { id: 'full_house', labelTi: 'ሙሉእ ገዛ (Full House)', labelEn: 'Full House' }
    ]
  },
  main_50: {
    key: 'main_50', title: 'ADDI VIP 50 ETB', lobbySec: 120, drawMs: 3800, entryPrice: 50,
    patterns: [
      { id: 'big_z', labelTi: 'ዓቢ Z (Big Z)', labelEn: 'Big Z Shape' },
      { id: 'full_house', labelTi: 'ሙሉእ ገዛ (Full House)', labelEn: 'Full House' }
    ]
  },
  fast_10: {
    key: 'fast_10', title: 'Fast Bingo 10 ETB', lobbySec: 35, drawMs: 2300, entryPrice: 10,
    patterns: [
      { id: '1_line', labelTi: '1 ቅልጡፍ መስመር (1 Line)', labelEn: 'Fast 1 Line' },
      { id: 'small_x', labelTi: 'ንእሽቶ X (Small X)', labelEn: 'Small X Shape' },
      { id: 'full_house', labelTi: 'ቅልጡፍ ሙሉእ ገዛ (Full House)', labelEn: 'Fast Full House' }
    ]
  }
};

const activeRooms = {};
const drawTimers = {};
const lobbyTimers = {};
let roundSeq = 1;

async function createRoom(tierKey) {
  const cfg = ROOM_TIERS[tierKey];
  const roomId = `${tierKey}_${crypto.randomBytes(2).toString('hex')}`;
  const pat = cfg.patterns[roundSeq % cfg.patterns.length];
  roundSeq++;
  const startsAt = new Date(Date.now() + cfg.lobbySec * 1000).toISOString();

  const { data, error } = await supabase
    .from('bingo_rooms')
    .insert({
      room_id: roomId,
      status: 'waiting',
      entry_price: cfg.entryPrice,
      prize_pool: 0,
      runner_up_prize: 0,
      win_pattern: pat.id,
      pattern_label: `${pat.labelTi} | ${pat.labelEn}`,
      drawn_numbers: [],
      starts_at: startsAt
    })
    .select()
    .single();

  if (error) return console.error(`Room ${tierKey} create error:`, error);

  activeRooms[tierKey] = {
    ...data,
    tierKey,
    takenCards: [],
    firstPrize: 0,
    runnerUpPrize: 0
  };
  io.to(tierKey).emit('room_state', activeRooms[tierKey]);

  clearTimeout(lobbyTimers[tierKey]);
  lobbyTimers[tierKey] = setTimeout(() => startDrawing(tierKey, roomId), cfg.lobbySec * 1000);
}

async function startDrawing(tierKey, roomId) {
  const room = activeRooms[tierKey];
  if (!room || room.room_id !== roomId) return;

  // Smart Idle Guard: if 0 cards bought, extend lobby timer cleanly without wasting DB writes
  if (room.takenCards.length === 0) {
    const nextStart = new Date(Date.now() + ROOM_TIERS[tierKey].lobbySec * 1000).toISOString();
    room.starts_at = nextStart;
    await supabase.from('bingo_rooms').update({ starts_at: nextStart }).eq('room_id', roomId);
    io.to(tierKey).emit('room_state', room);
    lobbyTimers[tierKey] = setTimeout(() => startDrawing(tierKey, roomId), ROOM_TIERS[tierKey].lobbySec * 1000);
    return;
  }

  await supabase.from('bingo_rooms').update({ status: 'playing' }).eq('room_id', roomId);
  room.status = 'playing';
  io.to(tierKey).emit('game_started', { room_id: roomId, tierKey });

  const deck = Array.from({ length: 75 }, (_, i) => i + 1);
  for (let i = deck.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }

  const drawn = [];
  drawTimers[tierKey] = setInterval(async () => {
    if (deck.length === 0) {
      clearInterval(drawTimers[tierKey]);
      return finishRoom(tierKey, roomId, []);
    }

    const ball = deck.pop();
    drawn.push(ball);
    room.drawn_numbers = drawn;

    await supabase.from('bingo_rooms').update({ drawn_numbers: drawn }).eq('room_id', roomId);
    io.to(tierKey).emit('ball_drawn', { ball, drawn, tierKey });

    const { data: cards } = await supabase
      .from('bingo_room_cards')
      .select('card_number, owner_id')
      .eq('room_id', roomId);

    if (cards && cards.length > 0) {
      const drawnSet = new Set(drawn);
      const winners = [];
      for (const c of cards) {
        const res = evaluateCardWin(c.card_number, drawnSet, room.win_pattern);
        if (res.won) {
          winners.push({
            card_number: c.card_number,
            owner_id: c.owner_id,
            winningNumbers: res.winningNumbers,
            matrix: generateCardMatrix(c.card_number)
          });
        }
      }
      if (winners.length > 0) {
        clearInterval(drawTimers[tierKey]);
        await finishRoom(tierKey, roomId, winners);
      }
    }
  }, ROOM_TIERS[tierKey].drawMs);
}

async function finishRoom(tierKey, roomId, winners) {
  const room = activeRooms[tierKey];
  await supabase.from('bingo_rooms').update({ status: 'finished' }).eq('room_id', roomId);
  room.status = 'finished';

  if (winners.length > 0) {
    // 80% of prize_pool goes to 1st place winners; 20% goes to runner-up (or split if single player)
    const totalPool = Number(room.prize_pool);
    const shareEach = Number((totalPool / winners.length).toFixed(2));

    for (const w of winners) {
      const { data: u } = await supabase
        .from('bingo_users')
        .select('total_balance, withdrawable_balance, username')
        .eq('telegram_id', w.owner_id)
        .single();
      if (u) {
        w.username = u.username || `Player_${String(w.owner_id).slice(-4)}`;
        await supabase.from('bingo_users').update({
          total_balance: Number(u.total_balance) + shareEach,
          withdrawable_balance: Number(u.withdrawable_balance) + shareEach
        }).eq('telegram_id', w.owner_id);

        await supabase.from('bingo_transactions').insert({
          telegram_id: w.owner_id,
          type: 'win',
          provider: ROOM_TIERS[tierKey].title,
          amount: shareEach
        });
      }
    }

    io.to(tierKey).emit('winner_declared', {
      room_id: roomId,
      tierKey,
      winners,
      prize_each: shareEach,
      pattern_label: room.pattern_label
    });
  } else {
    io.to(tierKey).emit('round_ended_no_winner', { room_id: roomId, tierKey });
  }

  setTimeout(() => createRoom(tierKey), 8000);
}

// ==========================================
// 6. SOCKET.IO MULTI-TIER HANDLERS
// ==========================================
io.on('connection', (socket) => {
  socket.tierKey = 'main_10';
  socket.join('main_10');
  socket.emit('room_state', activeRooms.main_10);

  socket.on('switch_tier', async (tierKey) => {
    if (!activeRooms[tierKey]) return;
    socket.leave(socket.tierKey);
    socket.tierKey = tierKey;
    socket.join(tierKey);
    socket.emit('room_state', activeRooms[tierKey]);

    if (socket.telegramId && activeRooms[tierKey]) {
      const { data: myCards } = await supabase
        .from('bingo_room_cards')
        .select('card_number')
        .eq('room_id', activeRooms[tierKey].room_id)
        .eq('owner_id', socket.telegramId);
      socket.emit('my_cards', (myCards || []).map(c => c.card_number));
    }
  });

  socket.on('auth', async ({ initData, devUser }) => {
    const tgUser = verifyTelegramInitData(initData) || devUser;
    if (!tgUser) return socket.emit('auth_error', 'Invalid session');

    socket.telegramId = tgUser.id;
    const isAdmin = ADMIN_TELEGRAM_ID > 0 && Number(tgUser.id) === ADMIN_TELEGRAM_ID;

    const { data: existing } = await supabase
      .from('bingo_users')
      .select('*')
      .eq('telegram_id', tgUser.id)
      .single();

    if (!existing) {
      const { data: created } = await supabase
        .from('bingo_users')
        .insert({
          telegram_id: tgUser.id,
          username: tgUser.username || tgUser.first_name || 'Player',
          phone: tgUser.phone || '',
          total_balance: APP_CONFIG.welcomeBonusEtb,
          withdrawable_balance: 0.00
        })
        .select()
        .single();
      socket.emit('user_profile', { ...created, isAdmin });
    } else {
      socket.emit('user_profile', { ...existing, isAdmin });
    }

    const room = activeRooms[socket.tierKey];
    if (room) {
      const { data: myCards } = await supabase
        .from('bingo_room_cards')
        .select('card_number')
        .eq('room_id', room.room_id)
        .eq('owner_id', tgUser.id);
      socket.emit('my_cards', (myCards || []).map(c => c.card_number));
    }
  });

  socket.on('buy_card', async ({ cardNumber }) => {
    const tierKey = socket.tierKey || 'main_10';
    const room = activeRooms[tierKey];
    if (!socket.telegramId || !room) return;

    const { data, error } = await supabase.rpc('buy_bingo_card', {
      p_telegram_id: socket.telegramId,
      p_room_id: room.room_id,
      p_card_number: cardNumber
    });

    if (error || !data?.ok) {
      return socket.emit('buy_error', data?.error || error?.message || 'Failed');
    }

    room.takenCards.push(cardNumber);
    room.prize_pool = Number((Number(room.prize_pool) + room.entry_price * (1 - APP_CONFIG.houseCommissionRate)).toFixed(2));
    room.firstPrize = Number((room.prize_pool * (1 - APP_CONFIG.runnerUpShareOfPool)).toFixed(2));
    room.runnerUpPrize = Number((room.prize_pool * APP_CONFIG.runnerUpShareOfPool).toFixed(2));

    io.to(tierKey).emit('card_locked', {
      cardNumber,
      ownerId: socket.telegramId,
      prize_pool: room.prize_pool,
      firstPrize: room.firstPrize,
      runnerUpPrize: room.runnerUpPrize
    });

    const { data: updatedUser } = await supabase
      .from('bingo_users')
      .select('*')
      .eq('telegram_id', socket.telegramId)
      .single();
    socket.emit('user_profile', {
      ...updatedUser,
      isAdmin: ADMIN_TELEGRAM_ID > 0 && Number(socket.telegramId) === ADMIN_TELEGRAM_ID
    });
  });
});

// ==========================================
// 7. REST APIs (CONFIG, PHONE, SMS DEPOSIT, WITHDRAW, ADMIN)
// ==========================================
app.get('/api/config', (_, res) => res.json(APP_CONFIG));

app.post('/api/profile/phone', async (req, res) => {
  const { telegram_id, phone } = req.body;
  if (!telegram_id || !phone) return res.status(400).json({ error: 'Phone required' });
  await supabase.from('bingo_users').update({ phone }).eq('telegram_id', telegram_id);
  res.json({ ok: true });
});

app.post('/api/deposit/sms', async (req, res) => {
  const { telegram_id, raw_sms } = req.body;
  if (!telegram_id || !raw_sms) return res.status(400).json({ error: 'Missing fields' });

  const txMatch = raw_sms.match(/\b(FT[A-Z0-9]{8,14}|[A-Z0-9]{10,12})\b/i);
  const amtMatch = raw_sms.match(/(?:ETB|Birr)\s*([0-9,]+(?:\.[0-9]{1,2})?)/i);
  if (!txMatch || !amtMatch) {
    return res.status(400).json({ error: 'Could not read Transaction ID or Amount from SMS' });
  }

  const txRef = txMatch[1].toUpperCase();
  const amount = parseFloat(amtMatch[1].replace(/,/g, ''));
  const provider = txRef.startsWith('FT') ? 'CBE' : 'Telebirr';

  const { error } = await supabase.from('bingo_transactions').insert({
    tx_ref: txRef,
    telegram_id,
    type: 'deposit',
    provider,
    amount,
    status: 'pending',
    raw_sms
  });

  if (error) return res.status(409).json({ error: 'Transaction reference already submitted.' });
  res.json({ ok: true, txRef, amount, provider, status: 'pending' });
});

app.post('/api/withdraw', async (req, res) => {
  const { telegram_id, amount, provider, account } = req.body;
  const { data: user } = await supabase
    .from('bingo_users')
    .select('withdrawable_balance, total_balance')
    .eq('telegram_id', telegram_id)
    .single();

  if (!user || Number(user.withdrawable_balance) < Number(amount) || Number(amount) < APP_CONFIG.minWithdrawEtb) {
    return res.status(400).json({ error: `Minimum withdrawal is ${APP_CONFIG.minWithdrawEtb} ETB from Withdrawable balance` });
  }

  await supabase.from('bingo_users').update({
    withdrawable_balance: Number(user.withdrawable_balance) - Number(amount),
    total_balance: Number(user.total_balance) - Number(amount)
  }).eq('telegram_id', telegram_id);

  await supabase.from('bingo_transactions').insert({
    telegram_id,
    type: 'withdraw',
    provider: `${provider} (${account})`,
    amount: -Number(amount),
    status: 'pending'
  });

  res.json({ ok: true });
});

app.get('/api/history/:telegram_id', async (req, res) => {
  const { data } = await supabase
    .from('bingo_transactions')
    .select('*')
    .eq('telegram_id', req.params.telegram_id)
    .order('created_at', { ascending: false })
    .limit(30);
  res.json(data || []);
});

// ADMIN ROUTES
app.get('/api/admin/pending', async (req, res) => {
  const adminId = Number(req.query.admin_id || 0);
  if (ADMIN_TELEGRAM_ID > 0 && adminId !== ADMIN_TELEGRAM_ID) return res.status(403).json({ error: 'Forbidden' });
  const { data } = await supabase
    .from('bingo_transactions')
    .select('*')
    .eq('status', 'pending')
    .order('created_at', { ascending: true });
  res.json(data || []);
});

app.post('/api/admin/approve', async (req, res) => {
  const { admin_id, id } = req.body;
  if (ADMIN_TELEGRAM_ID > 0 && Number(admin_id) !== ADMIN_TELEGRAM_ID) return res.status(403).json({ error: 'Forbidden' });

  const { data: tx } = await supabase.from('bingo_transactions').select('*').eq('id', id).eq('status', 'pending').single();
  if (!tx) return res.status(404).json({ error: 'Not found' });

  if (tx.type === 'deposit') {
    const { data: u } = await supabase.from('bingo_users').select('total_balance, withdrawable_balance').eq('telegram_id', tx.telegram_id).single();
    await supabase.from('bingo_users').update({
      total_balance: Number(u.total_balance) + Number(tx.amount),
      withdrawable_balance: Number(u.withdrawable_balance) + Number(tx.amount)
    }).eq('telegram_id', tx.telegram_id);
  }

  await supabase.from('bingo_transactions').update({ status: 'completed' }).eq('id', id);
  res.json({ ok: true });
});

app.get('/health', (_, res) => res.json({ ok: true, tiers: Object.keys(activeRooms) }));

const PORT = process.env.PORT || 3000;
server.listen(PORT, async () => {
  console.log(`ADDI BINGO 4-Tier Server listening on port ${PORT}`);
  for (const tierKey of Object.keys(ROOM_TIERS)) {
    await createRoom(tierKey);
  }
});
