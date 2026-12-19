import next from 'next';
import { createApp } from './app.js';

process.env.NODE_ENV = process.env.NODE_ENV || 'development';
const port = Number(process.env.PORT || 3000);

const nextApp = next({ dev: true, dir: 'web' });
const handle = nextApp.getRequestHandler();
await nextApp.prepare();

const app = createApp({ nextHandler: (req, res) => handle(req, res) });
app.listen(port, () => console.log(`Merchant Bloom CRM (dev) on http://localhost:${port}`));
