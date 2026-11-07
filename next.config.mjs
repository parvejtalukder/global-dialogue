/** @type {import('next').NextConfig} */
const nextConfig = {
  // Optional translation-queue packages are loaded lazily ONLY when
  // TRANSLATION_QUEUE=1. Opt them out of bundling so the app builds and runs
  // without them installed (queue mode stays OFF by default).
  serverExternalPackages: [
    "ioredis",
    "bullmq",
    "redis",
    "@socket.io/redis-adapter",
    "@socket.io/redis-emitter",
  ],
  experimental: {
    agentFeedback: true,
  },
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "i.ibb.co",
      },
      {
        protocol: "https",
        hostname: "res.cloudinary.com",
      },
    ],
  },
};

export default nextConfig;
