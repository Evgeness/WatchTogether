const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const os = require('os');

const app = express();
const server = http.createServer(app);

// Настройки Socket.IO с улучшенной стабильностью
const io = new Server(server, { 
    cors: { 
        origin: "*",
        methods: ["GET", "POST"]
    },
    transports: ['websocket', 'polling'],
    allowEIO3: true,
    pingTimeout: 60000,
    pingInterval: 25000,
    connectTimeout: 45000,
    maxHttpBufferSize: 1e7 // 10 MB
});

// Хранилище комнат
const rooms = new Map();

// Генерация пароля и ID комнаты
function generatePassword() {
    return Math.floor(100000 + Math.random() * 900000).toString();
}

function generateRoomId() {
    return Math.floor(100000 + Math.random() * 900000).toString();
}

// Очистка неактивных комнат (каждые 5 минут)
setInterval(() => {
    const now = Date.now();
    for (const [roomId, room] of rooms.entries()) {
        if (room.participants.size === 0) {
            rooms.delete(roomId);
            console.log(`Комната ${roomId} удалена (пустая)`);
        }
    }
}, 300000);

// Middleware для логирования
app.use((req, res, next) => {
    console.log(`${req.method} ${req.url} from ${req.ip}`);
    next();
});

app.use(express.static(path.join(__dirname, 'public')));

io.on('connection', (socket) => {
    console.log('Новое подключение:', socket.id);

    // Создание комнаты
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
            
            // Отправить подтверждение хосту
            socket.emit('roomCreated', { roomId, password });
        } catch (error) {
            console.error('Ошибка создания комнаты:', error);
            callback({ success: false, error: error.message });
        }
    });

    // Присоединение к комнате
    socket.on('joinRoom', ({ roomId, password, username }, callback) => {
        try {
            const room = rooms.get(roomId);
            if (!room) {
                return callback({ success: false, error: 'Комната не найдена' });
            }
            if (room.password !== password) {
                return callback({ success: false, error: 'Неверный пароль' });
            }
            
            // Добавляем участника
            room.participants.set(socket.id, { name: username, role: 'guest', joinTime: Date.now() });
            socket.join(roomId);
            socket.roomId = roomId;
            socket.role = 'guest';
            
            console.log(`${username} присоединился к комнате ${roomId}`);
            
            // Отправляем текущее состояние видео
            socket.emit('syncState', {
                videoUrl: room.videoUrl,
                embedType: room.videoEmbedType,
                currentTime: room.currentTime,
                isPlaying: room.isPlaying
            });
            
            callback({ success: true, isHost: false });
            
            // Обновляем список участников для всех
            updateParticipantsList(roomId);
            
            // Уведомляем чат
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

    // Загрузка видео (только хост)
    socket.on('loadVideo', ({ roomId, videoUrl, embedType }) => {
        const room = rooms.get(roomId);
        if (!room || room.hostId !== socket.id) {
            console.log(`Отказано в загрузке видео: не хост или комната не найдена`);
            return;
        }
        
        room.videoUrl = videoUrl;
        room.videoEmbedType = embedType || 'none';
        room.currentTime = 0;
        room.isPlaying = false;
        
        console.log(`Видео загружено в комнату ${roomId}: ${videoUrl.substring(0, 50)}...`);
        
        // Рассылаем всем гостям
        socket.to(roomId).emit('videoLoaded', {
            videoUrl: videoUrl,
            embedType: room.videoEmbedType,
            currentTime: 0,
            isPlaying: false
        });
        
        // Подтверждаем хосту
        socket.emit('videoLoadConfirm', { videoUrl });
    });

    // Управление воспроизведением (только хост)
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

    // Чат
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

    // Отключение пользователя
    socket.on('disconnect', () => {
        console.log('Отключение:', socket.id);
        
        if (!socket.roomId) return;
        
        const room = rooms.get(socket.roomId);
        if (!room) return;
        
        const user = room.participants.get(socket.id);
        if (!user) return;
        
        room.participants.delete(socket.id);
        
        // Если это был хост
        if (room.hostId === socket.id) {
            console.log(`Комната ${socket.roomId} закрыта (хост ушёл)`);
            io.to(socket.roomId).emit('roomClosed', 'Хост покинул комнату. Комната закрыта.');
            rooms.delete(socket.roomId);
            // Отключаем всех из комнаты
            io.in(socket.roomId).socketsLeave(socket.roomId);
        } else {
            // Обновляем список участников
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
    // Исключаем виртуальные адаптеры VirtualBox, VMware, WSL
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
