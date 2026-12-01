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

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const LOBBY_SECONDS = 60;
const DRAW_INTERVAL_MS = 3500;

// ==========================================
// 1. DETERMINISTIC 5x5 CARD GENERATOR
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

  const cols = [
    pick(1, 15, 5),   // B
    pick(16, 30, 5),  // I
    pick(31, 45, 5),  // N
    pick(46, 60, 5),  // G
    pick(61, 75, 5)   // O
  ];

  return Array.from({ length: 5 }, (_, r) =>
    Array.from({ length: 5 }, (_, c) => (r === 2 && c === 2 ? 0 : cols[c][r]))
  );
}

// ==========================================
// 2. PATTERN EVALUATOR
// ==========================================
function checkCardWin(cardNumber, drawnSet, winPattern) {
  const grid = generateCardMatrix(cardNumber);
  const hit = (r, c) => grid[r][c] === 0 || drawnSet.has(grid[r][c]);

  let completedLines = 0;
  for (let i = 0; i < 5; i++) {
    if ([0, 1, 2, 3, 4].every((c) => hit(i, c))) completedLines++;
    if ([0, 1, 2, 3, 4].every((r) => hit(r, i))) completedLines++;
  }
  if ([0, 1, 2, 3, 4].every((i) => hit(i, i))) completedLines++;
  if ([0, 1, 2, 3, 4].every((i) => hit(i, 4 - i))) completedLines++;

  if (winPattern === 'full_house') {
    return grid.every((row, r) => row.every((_, c) => hit(r, c)));
  }
  if (winPattern === '1_line') return completedLines >= 1;
  return completedLines >= 2;
}

// ==========================================
// 3. TELEGRAM AUTH HELPER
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
// 4. GAME ENGINE LOOP
// ==========================================
let currentRoom = null;
let drawTimer = null;

async function createNewRoom() {
  const roomId = crypto.randomBytes(4).toString('hex');
  const startsAt = new Date(Date.now() + LOBBY_SECONDS * 1000).toISOString();

  const { data, error } = await supabase
    .from('bingo_rooms')
    .insert({
      room_id: roomId,
      status: 'waiting',
      entry_price: 10,
      prize_pool: 0,
      win_pattern: '2_lines',
      pattern_label: '2 የቆሙ 2 አግዳሚ መስመሮች',
      drawn_numbers: [],
      starts_at: startsAt
    })
    .select()
    .single();

  if (error) {
    console.error('Room creation error:', error);
    return;
  }

  currentRoom = { ...data, takenCards: [] };
  io.emit('room_state', currentRoom);
  console.log(`ADDI BINGO Room created: ${roomId}`);

  setTimeout(() => startDrawingPhase(roomId), LOBBY_SECONDS * 1000);
}

async function startDrawingPhase(roomId) {
  if (!currentRoom || currentRoom.room_id !== roomId) return;

  await supabase.from('bingo_rooms').update({ status: 'playing' }).eq('room_id', roomId);
  currentRoom.status = 'playing';
  io.emit('game_started', { room_id: roomId });

  const deck = Array.from({ length: 75 }, (_, i) => i + 1);
  for (let i = deck.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }

  const drawn = [];
  drawTimer = setInterval(async () => {
    if (deck.length === 0) {
      clearInterval(drawTimer);
      await finishRoom(roomId, null);
      return;
    }

    const ball = deck.pop();
    drawn.push(ball);
    currentRoom.drawn_numbers = drawn;

    await supabase.from('bingo_rooms').update({ drawn_numbers: drawn }).eq('room_id', roomId);
    io.emit('ball_drawn', { ball, drawn });

    const { data: cards } = await supabase
      .from('bingo_room_cards')
      .select('card_number, owner_id')
      .eq('room_id', roomId);

    if (cards && cards.length > 0) {
      const drawnSet = new Set(drawn);
      const winners = cards.filter((c) =>
        checkCardWin(c.card_number, drawnSet, currentRoom.win_pattern)
      );

      if (winners.length > 0) {
        clearInterval(drawTimer);
        await finishRoom(roomId, winners);
      }
    }
  }, DRAW_INTERVAL_MS);
}

async function finishRoom(roomId, winners) {
  await supabase.from('bingo_rooms').update({ status: 'finished' }).eq('room_id', roomId);
  currentRoom.status = 'finished';

  if (winners && winners.length > 0) {
    const share = Number((currentRoom.prize_pool / winners.length).toFixed(2));
    for (const w of winners) {
      const { data: u } = await supabase
        .from('bingo_users')
        .select('total_balance, withdrawable_balance')
        .eq('telegram_id', w.owner_id)
        .single();

      if (u) {
        await supabase
          .from('bingo_users')
          .update({
            total_balance: Number(u.total_balance) + share,
            withdrawable_balance: Number(u.withdrawable_balance) + share
          })
          .eq('telegram_id', w.owner_id);

        await supabase.from('bingo_transactions').insert({
          telegram_id: w.owner_id,
          type: 'win',
          provider: 'System',
          amount: share
        });
      }
    }
    io.emit('winner_declared', { room_id: roomId, winners, prize_each: share });
  } else {
    io.emit('round_ended_no_winner', { room_id: roomId });
  }

  setTimeout(() => createNewRoom(), 8000);
}

// ==========================================
// 5. SOCKET.IO REAL-TIME EVENTS
// ==========================================
io.on('connection', (socket) => {
  socket.emit('room_state', currentRoom);

  socket.on('auth', async ({ initData, devUser }) => {
    const tgUser = verifyTelegramInitData(initData) || devUser;
    if (!tgUser) return socket.emit('auth_error', 'Invalid Telegram session');

    socket.telegramId = tgUser.id;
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
          phone: tgUser.phone || '0914000000',
          total_balance: 50.00,
          withdrawable_balance: 0.00
        })
        .select()
        .single();
      socket.emit('user_profile', created);
    } else {
      socket.emit('user_profile', existing);
    }

    if (currentRoom) {
      const { data: myCards } = await supabase
        .from('bingo_room_cards')
        .select('card_number')
        .eq('room_id', currentRoom.room_id)
        .eq('owner_id', tgUser.id);
      socket.emit('my_cards', (myCards || []).map((c) => c.card_number));
    }
  });

  socket.on('buy_card', async ({ cardNumber }) => {
    if (!socket.telegramId || !currentRoom) return;

    const { data, error } = await supabase.rpc('buy_bingo_card', {
      p_telegram_id: socket.telegramId,
      p_room_id: currentRoom.room_id,
      p_card_number: cardNumber
    });

    if (error || !data?.ok) {
      return socket.emit('buy_error', data?.error || error?.message || 'Failed');
    }

    currentRoom.takenCards.push(cardNumber);
    currentRoom.prize_pool = Number(currentRoom.prize_pool) + currentRoom.entry_price * 0.8;

    io.emit('card_locked', {
      cardNumber,
      ownerId: socket.telegramId,
      prize_pool: currentRoom.prize_pool
    });

    const { data: updatedUser } = await supabase
      .from('bingo_users')
      .select('*')
      .eq('telegram_id', socket.telegramId)
      .single();
    socket.emit('user_profile', updatedUser);
  });
});

// ==========================================
// 6. CBE / TELEBIRR SMS DEPOSIT PARSER
// ==========================================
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

  if (error) {
    return res.status(409).json({ error: 'This SMS transaction reference was already submitted.' });
  }

  res.json({ ok: true, txRef, amount, provider, status: 'pending' });
});

app.post('/api/withdraw', async (req, res) => {
  const { telegram_id, amount, provider, account } = req.body;
  const { data: user } = await supabase
    .from('bingo_users')
    .select('withdrawable_balance, total_balance')
    .eq('telegram_id', telegram_id)
    .single();

  if (!user || Number(user.withdrawable_balance) < Number(amount) || Number(amount) < 50) {
    return res.status(400).json({ error: 'Insufficient withdrawable balance (Min 50 ETB)' });
  }

  await supabase
    .from('bingo_users')
    .update({
      withdrawable_balance: Number(user.withdrawable_balance) - Number(amount),
      total_balance: Number(user.total_balance) - Number(amount)
    })
    .eq('telegram_id', telegram_id);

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

app.get('/health', (_, res) => res.send('ADDI BINGO Server Running'));

const PORT = process.env.PORT || 3000;
server.listen(PORT, async () => {
  console.log(`ADDI BINGO Server listening on port ${PORT}`);
  await createNewRoom();
});
