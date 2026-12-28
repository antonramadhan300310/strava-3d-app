import type { Metadata, Viewport } from "next";
import BootSplash from "@/components/BootSplash";
import "./globals.css";

// Loaded at runtime, not at build time: `next/font/google` fetches and parses the
// Google CSS during `next build`, which fails offline. `globals.css` keeps the same
// `--font-plus-jakarta` family with a system fallback for offline/CI builds.
const GOOGLE_FONTS_HREF =
  "https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&display=swap";

export const metadata: Metadata = {
  title: "ALLMOVA — Every Move Matters",
  description: "Pelacak aktivitas 3D, rute, dan rekor latihan ALLMOVA.",
  applicationName: "ALLMOVA",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
  userScalable: false,
  viewportFit: "cover",
  themeColor: "#0D1112",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="id">
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link rel="stylesheet" href={GOOGLE_FONTS_HREF} />
      </head>
      <body className="antialiased select-none">
        <BootSplash />
        {children}
      </body>
    </html>
  );
}
