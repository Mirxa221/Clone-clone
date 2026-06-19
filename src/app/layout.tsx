import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";
import { Toaster } from "@/components/ui/sonner";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "SiteClone — Clone any website into a clean ZIP",
  description: "Paste a URL. Get a downloadable ZIP with page-by-page HTML + CSS + assets, organized into clean folders.",
  keywords: ["website cloner", "site scraper", "html downloader", "css extractor", "zip export"],
  authors: [{ name: "SiteClone" }],
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
  <html lang="en" suppressHydrationWarning>
    <body
      suppressHydrationWarning
      className={`${geistSans.variable} ${geistMono.variable} antialiased bg-background text-foreground`}
    >
        {children}
        <Toaster />
      </body>
    </html>
  );
}

