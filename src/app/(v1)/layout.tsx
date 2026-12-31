import type { Metadata } from "next";
import { Sarabun } from "next/font/google";
import "../v1/v1.css";

const sarabun = Sarabun({
  subsets: ["thai", "latin"],
  weight: ["400", "500", "600", "700"],
  display: "swap",
  variable: "--font-v1-sarabun",
});

export const metadata: Metadata = {
  title: {
    default: "gridQ",
    template: "%s | gridQ",
  },
  description: "gridQ content planning workspace",
};

export default function V1RootGroupLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="th" className={sarabun.variable}>
      <body
        data-v1-root=""
        data-v1-theme="light"
        className="min-h-[100dvh] bg-[var(--v1-bg)] text-[var(--v1-text)] antialiased"
      >
        {children}
      </body>
    </html>
  );
}
