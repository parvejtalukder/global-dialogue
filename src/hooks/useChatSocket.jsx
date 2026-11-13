"use client"

import { auth } from '@/config/config.firebase';
import { onIdTokenChanged } from 'firebase/auth';
import React, { useEffect, useState } from 'react';
import { io } from 'socket.io-client';
import { recordVoiceEvent } from '@/lib/client/voice/diagnostics';
import { buildRealtimeUrl, createWsSocket, resolveRealtimeConfig } from '@/lib/client/realtimeSocket';

const useChatSocket = () => {

    const [socket, setSocket] = useState(null);

    useEffect(() => {

        let gtion = 0;
        let disposed = false;
        let activeSocket = null;

        // Unconfigured client (no NEXT_PUBLIC_FB_* at build time): there is no identity to
        // authenticate a realtime session with, and onIdTokenChanged(null) throws. Stay
        // inactive instead of crashing the chat surface.
        if (!auth) {
            return undefined;
        }

        const unsubscribe = onIdTokenChanged(auth,

            async (firebaseUser) => {

                let currGtion = ++gtion;
                activeSocket?.disconnect();
                activeSocket = null;
                setSocket(null);

                if (!firebaseUser) return;

                try {
                    const token = await firebaseUser?.getIdToken();
                    if (disposed || currGtion !== gtion) {
                        return;
                    }

                    // Transport selection: Socket.IO (local custom server, unchanged)
                    // or the Vercel raw-WebSocket endpoint behind the SAME adapter
                    // surface, so the rest of the app is transport agnostic.
                    const config = resolveRealtimeConfig({
                        NEXT_PUBLIC_REALTIME_TRANSPORT: process.env.NEXT_PUBLIC_REALTIME_TRANSPORT,
                        NEXT_PUBLIC_SOCKET_URL: process.env.NEXT_PUBLIC_SOCKET_URL,
                        NEXT_PUBLIC_REALTIME_PATH: process.env.NEXT_PUBLIC_REALTIME_PATH,
                    });

                    const newSocket =
                        config.transport === 'ws'
                            ? createWsSocket({
                                url: buildRealtimeUrl(
                                    config,
                                    token,
                                    typeof window !== 'undefined' ? window.location : undefined
                                ),
                            })
                            : io(config.origin || undefined, {
                                autoConnect: false,
                                // Vercel serves only WebSocket upgrades, so polling is
                                // disabled there. Local keeps both transports.
                                transports: config.transport === 'ws' ? ['websocket'] : undefined,
                                path: process.env.NEXT_PUBLIC_SOCKET_PATH || undefined,
                                auth: { token },
                            });

                    newSocket.on("connect", () => {
                        // Sanitized connection status only (never the token/URL).
                        recordVoiceEvent("socket_connect", null, { socketConnected: true });
                    })
                    newSocket.on("disconnect", () => {
                        recordVoiceEvent("socket_disconnect", "disconnect", { socketConnected: false });
                    })
                    newSocket.on("connect_error", () => {
                        // Sanitized: stable code only — never the raw message/URL/token.
                        recordVoiceEvent("socket_connect_error", "connect_error", { socketConnected: false });
                    })

                    activeSocket = newSocket;
                    setSocket(newSocket);
                    newSocket.connect();

                } catch (error) {
                    console.log("Socket initialization failed: ", error.message);
                }
            }
        );

        return () => {
            disposed = true;
            gtion++;
            unsubscribe();
            activeSocket?.disconnect();
        }

    }, [])

    return socket;
}

export default useChatSocket;
