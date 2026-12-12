const express = require('express');
const http = require('http');
const QRcode = require('qrcode');
const os = require('os');
const { Server } = require('socket.io');
const app = express();
const server = http.createServer(app);
const io = new Server(server);
const PORT = 3000;

app.use(express.static('public'));

// roomCode -> id сокета хоста
const rooms = new Map();

// ---------- Поиск IP для QR-кода ----------

// Имена адаптеров, которые почти наверняка виртуальные или VPN
const VIRTUAL_NAME = /vethernet|virtual|vbox|vmware|vmnet|hyper-v|docker|veth|^br-|wsl|^tun|^tap|tailscale|zerotier|hamachi|^wg|utun|ppp|vpn|loopback|bluetooth/i;

// MAC-префиксы популярных виртуальных машин (VMware, VirtualBox, Hyper-V, QEMU)
const VM_MAC_PREFIXES = [
    '00:05:69', '00:0c:29', '00:1c:14', '00:50:56',
    '08:00:27', '0a:00:27', '00:15:5d', '52:54:00',
];

// Возвращает список подходящих адресов: самый вероятный (Wi-Fi) первым
function getLocalIps() {
    const result = [];
    const interfaces = os.networkInterfaces();
    for (const name of Object.keys(interfaces)) {
        if (VIRTUAL_NAME.test(name)) continue;
        for (const iface of interfaces[name]) {
            const isIPv4 = iface.family === 'IPv4' || iface.family === 4;
            if (!isIPv4 || iface.internal) continue;
            if (iface.address.startsWith('169.254.')) continue; // сеть без DHCP
            const mac = (iface.mac || '').toLowerCase();
            if (VM_MAC_PREFIXES.some((p) => mac.startsWith(p))) continue;

            let score = 0;
            if (/wi-?fi|wlan|wireless|wlp|^en0$/i.test(name)) score += 100;
            else if (/ethernet|^eth|^enp|^eno/i.test(name)) score += 50;
            if (iface.address.startsWith('192.168.')) score += 30;
            else if (iface.address.startsWith('10.')) score += 10;

            result.push({ name, address: iface.address, score });
        }
    }
    return result.sort((a, b) => b.score - a.score);
}

function getLocalIp() {
    const ips = getLocalIps();
    return ips.length > 0 ? ips[0].address : 'localhost';
}

// Какой адрес зашить в QR. По приоритету:
// 1) HOST_IP из переменной окружения (ручной выбор)
// 2) адрес, по которому хост сам открыл страницу (если не localhost)
// 3) автоподбор через getLocalIp()
function getHostForQr(socket) {
    if (process.env.HOST_IP) return process.env.HOST_IP;
    const hostname = (socket.handshake.headers.host || '').split(':')[0];
    if (hostname && hostname !== 'localhost' && hostname !== '127.0.0.1') {
        return hostname;
    }
    return getLocalIp();
}

// ---------- Комнаты ----------

// Код генерирует сервер, чтобы два хоста не получили одинаковый
function makeRoomCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // без похожих символов
    let code;
    do {
        code = Array.from({ length: 4 }, () =>
            chars[Math.floor(Math.random() * chars.length)]
        ).join('');
    } while (rooms.has(code));
    return code;
}

io.on('connection', (socket) => {
    // Хост создаёт комнату и сразу получает код и QR
    socket.on('create-room', async (ack) => {
        if (typeof ack !== 'function') return;
        const roomCode = makeRoomCode();
        rooms.set(roomCode, socket.id);
        socket.join(roomCode);
        socket.data.roomCode = roomCode;
        socket.data.isHost = true;

        const url = `http://${getHostForQr(socket)}:${PORT}/controller.html?room=${roomCode}`;
        const qrDataUrl = await QRcode.toDataURL(url);
        ack({ roomCode, qrDataUrl, url });
    });

    // Телефон заходит в комнату
    socket.on('join-room', (roomCode, ack) => {
        roomCode = String(roomCode || '').toUpperCase();
        const hostId = rooms.get(roomCode);
        if (!hostId) {
            if (typeof ack === 'function') ack({ ok: false, error: 'Комната не найдена' });
            return;
        }
        socket.join(roomCode);
        socket.data.roomCode = roomCode;
        socket.data.isHost = false;

        io.to(hostId).emit('player-joined', socket.id);
        if (typeof ack === 'function') ack({ ok: true });
    });

    // Полное состояние контроллера уходит только хосту своей комнаты.
    // seq       - номер пакета (хост отбрасывает устаревшие)
    // left/right - зажата ли кнопка прямо сейчас
    // jump/color - счётчики нажатий (хост реагирует, когда число выросло)
    socket.on('controller-state', (d) => {
        if (socket.data.isHost || !d) return;
        const hostId = rooms.get(socket.data.roomCode);
        if (!hostId) return;
        io.to(hostId).emit('game-state', {
            playerId: socket.id,
            seq: Number(d.seq) || 0,
            left: !!d.left,
            right: !!d.right,
            jump: Number(d.jump) || 0,
            color: Number(d.color) || 0,
        });
    });

    // ---------- Замер задержки: телефон -> сервер -> хост -> сервер -> телефон ----------
    socket.on('latency-ping', (t) => {
        if (socket.data.isHost) return;
        const hostId = rooms.get(socket.data.roomCode);
        if (hostId) io.to(hostId).emit('latency-ping', { playerId: socket.id, t });
    });

    socket.on('latency-pong', ({ playerId, t } = {}) => {
        if (!socket.data.isHost) return;
        const target = io.sockets.sockets.get(playerId);
        // отвечаем только игроку из своей комнаты
        if (target && target.data.roomCode === socket.data.roomCode) {
            target.emit('latency-pong', t);
        }
    });

    socket.on('disconnect', () => {
        const { roomCode, isHost } = socket.data;
        if (!roomCode) return;

        if (isHost) {
            // Хост ушёл: сообщаем телефонам и закрываем комнату
            io.to(roomCode).emit('room-closed');
            rooms.delete(roomCode);
        } else {
            const hostId = rooms.get(roomCode);
            if (hostId) io.to(hostId).emit('player-left', socket.id);
        }
    });
});

server.listen(PORT, '0.0.0.0', () => {
    console.log(`server work on: http://localhost:${PORT}`);
    const ips = getLocalIps();
    if (ips.length === 0) {
        console.log('Подходящих сетевых адресов не найдено');
    } else {
        console.log('Найденные адреса (первый будет использован в QR):');
        ips.forEach((ip) => console.log(`  ${ip.address}  (${ip.name})`));
        console.log('Другой адрес можно задать вручную: переменная окружения HOST_IP');
    }
});