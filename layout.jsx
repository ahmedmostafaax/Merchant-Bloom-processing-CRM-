import './globals.css';
import Shell from './shell';

// Every page is rendered per request so the nonce-based CSP in web/middleware.js can stamp
// Next's own scripts. The pages are client components that fetch from the API anyway.
export const dynamic = 'force-dynamic';

export const metadata = {
  title: 'Merchant Bloom CRM',
  description: 'Processing CRM pilot - synthetic data only',
};

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body>
        <Shell>{children}</Shell>
      </body>
    </html>
  );
}
