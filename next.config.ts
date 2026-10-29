import type { NextConfig } from 'next';
// The app never uses next/image, so the image optimisation endpoint is switched off
// entirely (defence in depth for Next.js image-optimizer advisories).
const nextConfig: NextConfig = { reactStrictMode: true, images: { unoptimized: true } };
export default nextConfig;
