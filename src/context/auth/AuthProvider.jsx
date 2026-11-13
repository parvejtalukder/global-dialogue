"use client";

import { createUserWithEmailAndPassword, GoogleAuthProvider, onAuthStateChanged, sendPasswordResetEmail, signInWithEmailAndPassword, signInWithPopup, signOut, updateProfile } from "firebase/auth";
import { useEffect, useState } from "react";

import { AuthContext } from "./AuthContext";
import { auth, firebaseConfigured, missingFirebaseKeys } from "@/config/config.firebase";
import apiFetch from "@/utils/apiFetch";

const googleProvider = new GoogleAuthProvider();

// The client Firebase config is inlined at BUILD time (`next build` prerenders pages that
// import this module). When it is absent - e.g. a CI build without the NEXT_PUBLIC_FB_*
// variables - `auth` is null. Every action then fails with ONE readable Error that the
// login/register screens already surface as a toast, instead of a TypeError from inside the
// SDK, and the page itself still renders.
const missingConfigMessage =
  "Sign-in is unavailable: the Firebase client configuration is missing" +
  (missingFirebaseKeys.length ? ` (${missingFirebaseKeys.join(", ")})` : "") +
  ". Add the NEXT_PUBLIC_FB_* variables and rebuild.";

const requireAuth = () => {
  if (!auth) throw new Error(missingConfigMessage);
  return auth;
};

const getusersFromDB = async () => {
  try {
    const data = await apiFetch("/users/me");

    return data.user;
  } catch (error) {
    console.error("getusersFromDB error:", error);
    return null;
  }
};

const AuthProvider = ({ children }) => {

  const [user, setUser] = useState(null);
  // With no client configuration there is no session to wait for, so the first paint is NOT
  // a loading state - and the effect below never has to call setState synchronously.
  const [loading, setLoading] = useState(Boolean(auth));

  console.log(user);

  const registerUser = (email, password) => {
    return createUserWithEmailAndPassword(requireAuth(), email, password);
  };

  const signInUser = (email, password) => {
    return signInWithEmailAndPassword(requireAuth(), email, password);
  };

  const goWithGoogle = () => {
    return signInWithPopup(requireAuth(), googleProvider);
  };

  const sendReset = (email) => {
    const cleanEmail = String(email || "").trim();

    return sendPasswordResetEmail(requireAuth(), cleanEmail);
  };

  const logOut = () => {
    return signOut(requireAuth());
  };

  const updateUser = (profile) => {
    const current = requireAuth().currentUser;

    if (!current) {
      throw new Error("No authenticated user.");
    }

    return updateProfile(current, profile);
  };

  useEffect(() => {
    // Unconfigured client: there is no session to observe, and onAuthStateChanged(null)
    // throws. `loading` already starts false for this case (see useState above).
    if (!auth) {
      return undefined;
    }

    const unsubscribe = onAuthStateChanged(auth, async (currentUser) => {
      try {
        if (!currentUser) {
          setUser(null);
          return;
        }
        const usersFromDB = await getusersFromDB();
        setUser({
          ...currentUser,
          role: usersFromDB?.role ?? null,
          dbUser: usersFromDB,
        });
      } catch (error) {
        console.error("Auth state error:", error);
        setUser(currentUser);
      } finally {
        setLoading(false);
      }
    });

    return () => unsubscribe();
  }, []);

  const authInfo = {
    user,
    loading,
    // False when the build had no Firebase client config: sign-in is disabled and
    // missingConfigMessage explains why (key names only, never values).
    configured: firebaseConfigured,
    setLoading,
    registerUser,
    signInUser,
    goWithGoogle,
    sendReset,
    logOut,
    updateUser,
  };

  return (
    <AuthContext.Provider value={authInfo}>
      {children}
    </AuthContext.Provider>
  );
};

export default AuthProvider;