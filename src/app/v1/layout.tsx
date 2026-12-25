export default function V1Layout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="th">
      <body className="min-h-screen bg-[#F7F8FA] text-[#17212F] antialiased">
        {children}
      </body>
    </html>
  );
}
