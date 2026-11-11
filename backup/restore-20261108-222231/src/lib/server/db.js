import { MongoClient } from "mongodb";

// Cache the connection on the Node global so that Next.js dev HMR and the
// custom Socket.IO server share a single MongoDB connection.
const cache = (globalThis.__kkiSmartConnectsMongo ??= {});

export const connectDB = async () => {
  if (cache.db) return cache.db;
  if (cache.promise) return cache.promise;

  if (!process.env.MONGODB_URI) {
    throw new Error("MONGODB_URI is missing.");
  }

  cache.promise = (async () => {
    const client = new MongoClient(process.env.MONGODB_URI);
    cache.client = client;

    await client.connect();

    const database = client.db(
      process.env.DB_NAME || "kki_smart_connects"
    );

    await database.command({ ping: 1 });

    console.log(`MongoDB connected: ${database.databaseName}`);

    cache.db = database;
    return database;
  })();

  try {
    return await cache.promise;
  } catch (error) {
    cache.promise = undefined;
    cache.client = undefined;
    throw error;
  }
};

export const getDB = async () => {
  if (cache.db) return cache.db;
  return connectDB();
};

export const closeDB = async () => {
  if (cache.client) {
    await cache.client.close();
    cache.client = undefined;
    cache.db = undefined;
    cache.promise = undefined;
  }
};
