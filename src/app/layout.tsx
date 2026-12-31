import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'gridQ',
  description: 'gridQ content planning workspace',
  icons: {
    icon: '/favicon.svg',
  },
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return children;
}
