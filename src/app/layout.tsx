import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "3D Track Viewer",
  description: "Upload a GPX track and view it on a 3D satellite terrain map.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="ru">
      <body className="min-h-screen antialiased">{children}</body>
    </html>
  );
}
