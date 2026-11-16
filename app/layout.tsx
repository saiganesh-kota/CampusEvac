import type { Metadata, Viewport } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "CampusEvac: Two views. One safe exit.",
  description:
    "A two-player evacuation drill in the browser. The evacuee moves through the campus; the warden sees the hazards and talks them out.",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  interactiveWidget: "resizes-content",
  themeColor: "#16111e",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className="h-full antialiased">
      <body className="flex h-full min-h-0 flex-col overflow-hidden overscroll-none">
        {children}
      </body>
    </html>
  );
}
