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

function getLocalIp(){
    const interface = os.networkInterfaces();
    for(const name of Object.keys(interface)){
        for(const iface of interface[name]){
            if(iface.family === 'IPv4' && !iface.internal){
                return iface.address;
            }
        }
    }
    return 'localhost';
}

io.on('connection', (socket) => {
    socket.on('create-room', async(roomCode) => {
        socket.join(roomCode);
        const ip = '192.168.207.184'; //getLocalIp();
        const url = `http://${ip}:${PORT}/controller.html?room=${roomCode}`;
        const qrDataUrl = await QRcode.toDataURL(url);
        io.to(roomCode).emit('qr-generated', { qrDataUrl, url });
    });
    socket.on('join-room', (roomCode) => {
        socket.join(roomCode);
        io.to(roomCode).emit('player-joined', socket.id);
    });
    socket.on('controller-action', ({ roomCode, action }) => {
        io.to(roomCode).emit('game-action', { playerId: socket.id, action});
    });
});

server.listen(PORT, '0.0.0.0', () => {
    console.log(`server work on: http://localhost:${PORT}`);
});

