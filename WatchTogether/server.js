const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const fs = require('fs');
const multer = require('multer');

const app = express();
const server = http.createServer(app);

// ========== МАКСИМАЛЬНЫЕ ТАЙМАУТЫ ДЛЯ БОЛЬШИХ ФАЙЛОВ ==========
server.timeout = 60 * 60 * 1000;          // 60 минут
server.headersTimeout = 65 * 60 * 1000;
if (server.requestTimeout) server.requestTimeout = 60 * 60 * 1000;

app.use(express.json({ limit: '2gb' }));
app.use(express.urlencoded({ limit: '2gb', extended: true }));

const io = new Server(server, { cors: { origin: "*", methods: ["GET", "POST"] } });

const rooms = new Map();

setInterval(() => {
    const now = Date.now();
    for (const [id, room] of rooms.entries()) {
        if (room.lastActive && now - room.lastActive > 1000 * 60 * 60 * 6) {
            rooms.delete(id);
            console.log(`🧹 Комната ${id} удалена`);
        }
    }
}, 600000);

// Multer
const uploadDir = path.join(__dirname, 'public/uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

const storage = multer.diskStorage({
    destination: (_, __, cb) => cb(null, uploadDir),
    filename: (_, file, cb) => {
        cb(null, `video-${Date.now()}${path.extname(file.originalname)}`);
    }
});

const upload = multer({
    storage,
    limits: { fileSize: 2 * 1024 * 1024 * 1024 } // 2 ГБ
});

// Socket.IO
io.on('connection', (socket) => {
    socket.data.roomId = null;

    socket.on('createRoom', (username, cb) => {
        const roomId = String(Math.floor(100000 + Math.random() * 900000));
        const password = Math.random().toString(36).slice(2, 8);
        const room = {
            host: socket.id,
            password,
            participants: new Map(),
            state: {
                videoUrl: null,
                embedType: null,
                currentTime: 0,
                isPlaying: false,
                lastUpdate: Date.now(),
                extra: {}
            },
            lastActive: Date.now()
        };
        rooms.set(roomId, room);
        room.participants.set(socket.id, { id: socket.id, name: username, role: 'host' });
        socket.join(roomId);
        socket.data.roomId = roomId;
        cb({ success: true, roomId, password });
    });

    socket.on('joinRoom', ({ roomId, password, username }, cb) => {
        const room = rooms.get(roomId);
        if (!room || room.password !== password) {
            return cb({ success: false, error: 'Invalid room or password' });
        }
        room.participants.set(socket.id, { id: socket.id, name: username, role: 'guest' });
        room.lastActive = Date.now();
        socket.join(roomId);
        socket.data.roomId = roomId;
        cb({ success: true });
        socket.emit('syncState', room.state);
        io.to(roomId).emit('participantsUpdate', Array.from(room.participants.values()));
    });

    socket.on('loadVideo', (data) => {
        const room = rooms.get(data.roomId);
        if (!room || socket.id !== room.host) return;
        room.state = {
            videoUrl: data.videoUrl,
            embedType: data.embedType,
            currentTime: 0,
            isPlaying: false,
            lastUpdate: Date.now(),
            extra: data.extra || {}
        };
        io.to(data.roomId).emit('videoLoaded', room.state);
    });

    socket.on('sync', ({ roomId, currentTime, isPlaying }) => {
        const room = rooms.get(roomId);
        if (!room || socket.id !== room.host) return;
        room.state.currentTime = currentTime;
        room.state.isPlaying = isPlaying;
        room.state.lastUpdate = Date.now();
        room.lastActive = Date.now();
        socket.to(roomId).emit('sync', {
            currentTime,
            isPlaying,
            timestamp: room.state.lastUpdate
        });
    });

    socket.on('chatMessage', ({ roomId, username, text }) => {
        const room = rooms.get(roomId);
        if (!room) return;
        room.lastActive = Date.now();
        io.to(roomId).emit('chatMessage', { username, text, timestamp: Date.now() });
    });

    socket.on('disconnect', () => {
        const roomId = socket.data.roomId;
        if (!roomId) return;
        const room = rooms.get(roomId);
        if (!room) return;
        room.participants.delete(socket.id);
        if (room.host === socket.id) {
            io.to(roomId).emit('roomClosed', 'Host left');
            rooms.delete(roomId);
        } else {
            io.to(roomId).emit('participantsUpdate', Array.from(room.participants.values()));
        }
    });
});

// Загрузка файла
app.post('/upload-video', (req, res) => {
    upload.single('video')(req, res, (err) => {
        if (err instanceof multer.MulterError) {
            if (err.code === 'LIMIT_FILE_SIZE') {
                return res.status(413).json({ error: 'Файл слишком большой (макс. 2 ГБ)' });
            }
            return res.status(500).json({ error: err.message });
        } else if (err) {
            console.error('Upload error:', err);
            return res.status(500).json({ error: 'Ошибка загрузки' });
        }
        if (!req.file) {
            return res.status(400).json({ error: 'Файл не получен' });
        }
        const sizeMB = (req.file.size / 1024 / 1024).toFixed(2);
        console.log(`✅ Загружен: ${req.file.filename} (${sizeMB} MB)`);
        res.json({ url: `/uploads/${req.file.filename}` });
    });
});

// Пригласительная ссылка
app.get('/join', (req, res) => {
    const { roomId, password } = req.query;
    if (!roomId || !password) return res.send('Missing params');
    res.send(`
        <!DOCTYPE html>
        <html>
        <head><meta charset="UTF-8"></head>
        <body>
            <script>
                localStorage.setItem('autoJoinRoomId', '${roomId}');
                localStorage.setItem('autoJoinPassword', '${password}');
                window.location.href = '/';
            </script>
        </body>
        </html>
    `);
});

app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(uploadDir));

const PORT = 3000;
server.listen(PORT, '0.0.0.0', () => {
    console.log(`Сервер запущен: http://localhost:${PORT}`);
});