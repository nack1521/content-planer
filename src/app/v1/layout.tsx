import type { Metadata } from "next";
import "./v1.css";

export const metadata: Metadata = {
  title: {
    default: "gridQ",
    template: "%s | gridQ",
  },
  description: "gridQ content planning workspace",
};

export default function V1Layout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="th">
      <body
        data-v1-root=""
        className="min-h-[100dvh] bg-[#F7F8FA] text-[#17212F] antialiased"
      >
        {children}
      </body>
    </html>
  );
}
