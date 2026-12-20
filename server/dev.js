// The dev server boots the same way the real one does: schema first, then Next. A dev server on a
// stale schema fails with errors that look like application bugs, so the migrate step is not left to
// whoever remembers to run it.
//
// NODE_ENV is set before anything imports the database module (ES module imports are evaluated
// first, so the values have to be set at the top and the imports loaded dynamically).

process.env.NODE_ENV = process.env.NODE_ENV || 'development';

const { default: next } = await import('next');
const { createApp } = await import('./app.js');
const { migrate } = await import('../scripts/migrate.js');

const port = Number(process.env.PORT || 3000);

await migrate({ silent: true });

const nextApp = next({ dev: true, dir: 'web' });
const handle = nextApp.getRequestHandler();
await nextApp.prepare();

const app = createApp({ nextHandler: (req, res) => handle(req, res) });
app.listen(port, () => console.log(`Merchant Bloom CRM (dev) on http://localhost:${port}`));
