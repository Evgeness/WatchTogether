const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const os = require('os');
const multer = require('multer');
const fs = require('fs');

const app = express();
const server = http.createServer(app);

// Настройки Socket.IO
const io = new Server(server, { 
    cors: { origin: "*", methods: ["GET", "POST"] },
    transports: ['websocket', 'polling'],
    allowEIO3: true,
    pingTimeout: 60000,
    pingInterval: 25000,
    connectTimeout: 45000,
    maxHttpBufferSize: 1e8 // 100 MB
});

// Настройка multer для загрузки видеофайлов
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        const uploadDir = path.join(__dirname, 'public', 'uploads');
        if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
        cb(null, uploadDir);
    },
    filename: (req, file, cb) => {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        const ext = path.extname(file.originalname);
        cb(null, 'video-' + uniqueSuffix + ext);
    }
});
const upload = multer({ 
    storage: storage,
    limits: { fileSize: 500 * 1024 * 1024 } // 500 MB
});

// Хранилище комнат
const rooms = new Map();

function generatePassword() {
    return Math.floor(100000 + Math.random() * 900000).toString();
}

function generateRoomId() {
    return Math.floor(100000 + Math.random() * 900000).toString();
}

// Очистка неактивных комнат (каждые 5 минут)
setInterval(() => {
    for (const [roomId, room] of rooms.entries()) {
        if (room.participants.size === 0) {
            rooms.delete(roomId);
            console.log(`Комната ${roomId} удалена (пустая)`);
        }
    }
}, 300000);

// Middleware
app.use((req, res, next) => {
    console.log(`${req.method} ${req.url} from ${req.ip}`);
    next();
});
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(path.join(__dirname, 'public', 'uploads')));

// Обработка загрузки видеофайла
app.post('/upload-video', upload.single('video'), (req, res) => {
    if (!req.file) {
        return res.status(400).json({ error: 'Файл не загружен' });
    }
    const fileUrl = `/uploads/${req.file.filename}`;
    res.json({ url: fileUrl });
});

// Маршрут для присоединения по ссылке
app.get('/join', (req, res) => {
    const { roomId, password } = req.query;
    if (!roomId || !password) {
        return res.send(`
            <!DOCTYPE html>
            <html>
            <head><meta charset="UTF-8"><title>Ошибка</title></head>
            <body>
                <h1>Неверная ссылка для присоединения</h1>
                <p>Отсутствуют параметры roomId или password.</p>
                <a href="/">Вернуться на главную</a>
            </body>
            </html>
        `);
    }
    res.send(`
        <!DOCTYPE html>
        <html>
        <head>
            <meta charset="UTF-8">
            <title>Присоединение к комнате...</title>
            <script>
                localStorage.setItem('autoJoinRoomId', '${roomId}');
                localStorage.setItem('autoJoinPassword', '${password}');
                window.location.href = '/';
            </script>
        </head>
        <body>
            <p>Перенаправление на главную страницу для автоматического присоединения...</p>
        </body>
        </html>
    `);
});

io.on('connection', (socket) => {
    console.log('Новое подключение:', socket.id);

    socket.on('createRoom', (username, callback) => {
        try {
            const roomId = generateRoomId();
            const password = generatePassword();
            rooms.set(roomId, {
                hostId: socket.id,
                password: password,
                videoUrl: '',
                videoEmbedType: 'none',
                currentTime: 0,
                isPlaying: false,
                participants: new Map([[socket.id, { name: username, role: 'host', joinTime: Date.now() }]]),
                createdAt: Date.now()
            });
            socket.join(roomId);
            socket.roomId = roomId;
            socket.role = 'host';
            console.log(`Комната создана: ${roomId} (хост: ${username})`);
            callback({ success: true, roomId, password });
            socket.emit('roomCreated', { roomId, password });
        } catch (error) {
            console.error('Ошибка создания комнаты:', error);
            callback({ success: false, error: error.message });
        }
    });

    socket.on('joinRoom', ({ roomId, password, username }, callback) => {
        try {
            const room = rooms.get(roomId);
            if (!room) return callback({ success: false, error: 'Комната не найдена' });
            if (room.password !== password) return callback({ success: false, error: 'Неверный пароль' });
            room.participants.set(socket.id, { name: username, role: 'guest', joinTime: Date.now() });
            socket.join(roomId);
            socket.roomId = roomId;
            socket.role = 'guest';
            console.log(`${username} присоединился к комнате ${roomId}`);
            socket.emit('syncState', {
                videoUrl: room.videoUrl,
                embedType: room.videoEmbedType,
                currentTime: room.currentTime,
                isPlaying: room.isPlaying
            });
            callback({ success: true, isHost: false });
            updateParticipantsList(roomId);
            io.to(roomId).emit('chatMessage', {
                username: 'Система',
                text: `${username} присоединился к комнате`,
                timestamp: Date.now(),
                isSystem: true
            });
        } catch (error) {
            console.error('Ошибка присоединения:', error);
            callback({ success: false, error: error.message });
        }
    });

    socket.on('loadVideo', ({ roomId, videoUrl, embedType }) => {
        const room = rooms.get(roomId);
        if (!room || room.hostId !== socket.id) return;
        room.videoUrl = videoUrl;
        room.videoEmbedType = embedType || 'none';
        room.currentTime = 0;
        room.isPlaying = false;
        console.log(`Видео загружено в комнату ${roomId}: ${videoUrl.substring(0, 50)}...`);
        socket.to(roomId).emit('videoLoaded', {
            videoUrl: videoUrl,
            embedType: room.videoEmbedType,
            currentTime: 0,
            isPlaying: false
        });
        socket.emit('videoLoadConfirm', { videoUrl });
    });

    // Правильные обработчики play/pause/seek (только хост может отправлять)
    socket.on('play', ({ roomId, currentTime }) => {
        const room = rooms.get(roomId);
        if (!room || room.hostId !== socket.id) return;
        room.isPlaying = true;
        room.currentTime = currentTime;
        socket.to(roomId).emit('play', { currentTime });
    });

    socket.on('pause', ({ roomId, currentTime }) => {
        const room = rooms.get(roomId);
        if (!room || room.hostId !== socket.id) return;
        room.isPlaying = false;
        room.currentTime = currentTime;
        socket.to(roomId).emit('pause', { currentTime });
    });

    socket.on('seek', ({ roomId, currentTime }) => {
        const room = rooms.get(roomId);
        if (!room || room.hostId !== socket.id) return;
        room.currentTime = currentTime;
        socket.to(roomId).emit('seek', { currentTime });
    });

    socket.on('chatMessage', ({ roomId, username, text }) => {
        const room = rooms.get(roomId);
        if (!room) return;
        io.to(roomId).emit('chatMessage', {
            username,
            text,
            timestamp: Date.now(),
            isSystem: false
        });
    });

    socket.on('disconnect', () => {
        console.log('Отключение:', socket.id);
        if (!socket.roomId) return;
        const room = rooms.get(socket.roomId);
        if (!room) return;
        const user = room.participants.get(socket.id);
        if (!user) return;
        room.participants.delete(socket.id);
        if (room.hostId === socket.id) {
            console.log(`Комната ${socket.roomId} закрыта (хост ушёл)`);
            io.to(socket.roomId).emit('roomClosed', 'Хост покинул комнату. Комната закрыта.');
            rooms.delete(socket.roomId);
            io.in(socket.roomId).socketsLeave(socket.roomId);
        } else {
            updateParticipantsList(socket.roomId);
            io.to(socket.roomId).emit('chatMessage', {
                username: 'Система',
                text: `${user.name} покинул комнату`,
                timestamp: Date.now(),
                isSystem: true
            });
        }
    });

    function updateParticipantsList(roomId) {
        const room = rooms.get(roomId);
        if (!room) return;
        const participants = Array.from(room.participants.entries()).map(([id, data]) => ({
            id: id,
            name: data.name,
            role: data.role
        }));
        io.to(roomId).emit('participantsUpdate', participants);
    }
});

function getLocalIp() {
    const interfaces = os.networkInterfaces();
    for (const name of Object.keys(interfaces)) {
        for (const iface of interfaces[name]) {
            if (iface.family === 'IPv4' && !iface.internal && iface.address.startsWith('192.168.1.')) {
                return iface.address;
            }
        }
    }
    for (const name of Object.keys(interfaces)) {
        for (const iface of interfaces[name]) {
            if (iface.family === 'IPv4' && !iface.internal && iface.address.startsWith('192.168.')) {
                return iface.address;
            }
        }
    }
    for (const name of Object.keys(interfaces)) {
        for (const iface of interfaces[name]) {
            if (iface.family === 'IPv4' && !iface.internal && 
                !name.includes('VirtualBox') && !name.includes('VMware') && !name.includes('vEthernet') &&
                !iface.address.startsWith('192.168.56.')) {
                return iface.address;
            }
        }
    }
    for (const name of Object.keys(interfaces)) {
        for (const iface of interfaces[name]) {
            if (iface.family === 'IPv4' && !iface.internal) {
                return iface.address;
            }
        }
    }
    return '127.0.0.1';
}

// Функция очистки папки uploads
function cleanUploadsFolder() {
    const uploadDir = path.join(__dirname, 'public', 'uploads');
    if (fs.existsSync(uploadDir)) {
        const files = fs.readdirSync(uploadDir);
        for (const file of files) {
            const filePath = path.join(uploadDir, file);
            try {
                fs.unlinkSync(filePath);
                console.log(`Удалён файл: ${file}`);
            } catch (err) {
                console.error(`Ошибка удаления ${file}:`, err);
            }
        }
        console.log(`Папка uploads очищена (${files.length} файлов)`);
    } else {
        fs.mkdirSync(uploadDir, { recursive: true });
        console.log('Папка uploads создана');
    }
}

// Вызвать очистку ПЕРЕД запуском сервера
cleanUploadsFolder();

const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => {
    const localIp = getLocalIp();
    console.log('\n=================================');
    console.log(' СЕРВЕР ЗАПУЩЕН!');
    console.log('=================================');
    console.log(`Локальный доступ: http://localhost:${PORT}`);
    console.log(`Доступ в сети:    http://${localIp}:${PORT}`);
    console.log('=================================');
    console.log('Чтобы подключиться с другого устройства:');
    console.log(`   1. Подключитесь к той же Wi-Fi сети`);
    console.log(`   2. Откройте в браузере: http://${localIp}:${PORT}`);
    console.log('=================================\n');
});