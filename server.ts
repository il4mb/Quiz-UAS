import "reflect-metadata";
import { createServer } from "http";
import next from "next";
import { WebSocketServer } from "ws";
import { setupWSConnection } from './src/libs/utils';

const PORT = Number(process.env.PORT) || 3000;
const dev = process.env.NODE_ENV !== "production";

const app = next({ dev });
const handle = app.getRequestHandler();

app.prepare().then(() => {
    const server = createServer((req, res) => {
        handle(req, res);
    });

    const wss = new WebSocketServer({ noServer: true });

    wss.on("connection", setupWSConnection);

    server.on("upgrade", (req, socket, head) => {
        wss.handleUpgrade(req, socket, head, (ws) => {
            wss.emit("connection", ws, req);
        });
    });

    server.listen(PORT, () => {
        console.log(`🚀 http://localhost:${PORT}`);
        console.log(`🔌 ws://localhost:${PORT}`);
    });
});
