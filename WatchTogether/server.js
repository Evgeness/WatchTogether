const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const os = require('os');
const multer = require('multer');
const fs = require('fs');

const app = express();
const server = http.createServer(app);

const io = new Server(server, {
    cors: { origin: "*", methods: ["GET", "POST"] }
});

// =====================
// ROOMS
// =====================
const rooms = new Map();

// =====================
// CLEANUP
// =====================
setInterval(() => {
    const now = Date.now();

    for (const [id, room] of rooms.entries()) {
        if (room.lastActive && now - room.lastActive > 1000 * 60 * 60 * 6) {
            rooms.delete(id);
        }
    }
}, 600000);

// =====================
// MULTER
// =====================
const uploadDir = path.join(__dirname, 'public/uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

const storage = multer.diskStorage({
    destination: (_, __, cb) => cb(null, uploadDir),
    filename: (_, file, cb) => {
        cb(null, `video-${Date.now()}${path.extname(file.originalname)}`);
    }
});

const upload = multer({ storage });

// =====================
// SOCKET
// =====================
io.on('connection', (socket) => {

    socket.data.roomId = null;

    // ---------------------
    // CREATE ROOM
    // ---------------------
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

        room.participants.set(socket.id, {
            id: socket.id,
            name: username,
            role: 'host'
        });

        socket.join(roomId);
        socket.data.roomId = roomId;

        cb({ success: true, roomId, password });
    });

    // ---------------------
    // JOIN ROOM
    // ---------------------
    socket.on('joinRoom', ({ roomId, password, username }, cb) => {
        const room = rooms.get(roomId);

        if (!room || room.password !== password) {
            return cb({ success: false, error: 'Invalid room' });
        }

        room.participants.set(socket.id, {
            id: socket.id,
            name: username,
            role: 'guest'
        });

        room.lastActive = Date.now();

        socket.join(roomId);
        socket.data.roomId = roomId;

        cb({ success: true });

        socket.emit('syncState', room.state);

        io.to(roomId).emit(
            'participantsUpdate',
            Array.from(room.participants.values())
        );
    });

    // ---------------------
    // LOAD VIDEO
    // ---------------------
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

    // ---------------------
    // SYNC (FIXED)
    // ---------------------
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

    // ---------------------
    // CHAT
    // ---------------------
    socket.on('chatMessage', ({ roomId, username, text }) => {
        const room = rooms.get(roomId);
        if (!room) return;

        room.lastActive = Date.now();

        io.to(roomId).emit('chatMessage', {
            username,
            text,
            timestamp: Date.now()
        });
    });

    // ---------------------
    // DISCONNECT (OPTIMIZED)
    // ---------------------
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
            io.to(roomId).emit(
                'participantsUpdate',
                Array.from(room.participants.values())
            );
        }
    });
});

// =====================
// UPLOAD
// =====================
app.post('/upload-video', upload.single('video'), (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file' });

    res.json({
        url: `/uploads/${req.file.filename}`
    });
});

app.get('/join', (req, res) => {
    const { roomId, password } = req.query;

    if (!roomId || !password) {
        return res.send('Missing params');
    }

    res.send(`
        <!DOCTYPE html>
        <html>
        <head>
            <meta charset="UTF-8">
            <script>
                localStorage.setItem('autoJoinRoomId', '${roomId}');
                localStorage.setItem('autoJoinPassword', '${password}');
                window.location.href = '/';
            </script>
        </head>
        <body>Redirecting...</body>
        </html>
    `);
});

app.use(express.static(path.join(__dirname, 'public')));

// =====================
// STATIC
// =====================
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(uploadDir));

// =====================
server.listen(3000, '127.0.0.1', () => {
    console.log('http://localhost:3000');
});