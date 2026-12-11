"use client";

import React, { useState, useEffect, Suspense } from "react";
import Link from "next/link";
import Image from "next/image";
import { useRouter, useSearchParams } from "next/navigation";
import {
  ArrowLeft,
  Mail,
  Lock,
  Eye,
  EyeOff,
  RotateCcw,
  AlertCircle,
  CheckCircle2,
  LogOut,
  Loader2
} from "lucide-react";
import { isAuthRetryableFetchError } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/client";
import { signOutAction } from "@/lib/actions/auth";
import { type UserProfile, getDashboardPathForRole } from "@/lib/supabase/auth-utils";
import { useAdmin } from "@/context/AdminContext";

const AUTH_CONNECTION_ERROR = "Could not reach the Ice Spot sign-in service. Check your internet connection and try again.";

function LoginForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { resetDemoData } = useAdmin();

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [isVerified, setIsVerified] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [activeSession, setActiveSession] = useState<{
    email: string;
    role: string;
  } | null>(null);

  const isLocked = isLoading || isVerified;

  // Surface any redirect error codes safely
  useEffect(() => {
    const errorParam = searchParams.get("error");
    if (errorParam === "profile_inactive") {
      setErrorMessage("Your administrative profile has been deactivated. Please contact an administrator.");
    } else if (errorParam === "profile_missing") {
      setErrorMessage("No administrative profile was found for this user. Access denied.");
    } else if (errorParam === "forbidden") {
      setErrorMessage("You do not have permission to view that section with your current role.");
    } else if (errorParam === "unauthenticated") {
      setErrorMessage("Please sign in with your administrator credentials to access that portal.");
    }
  }, [searchParams]);

  // Inspect session for active status without auto-navigating away unprompted
  useEffect(() => {
    let isMounted = true;
    async function checkSession() {
      try {
        const supabase = createClient();
        const {
          data: { session }
        } = await supabase.auth.getSession();

        if (session?.user && isMounted) {
          const { data: profileData } = await supabase
            .from("profiles")
            .select("*")
            .eq("id", session.user.id)
            .single();

          const profile = profileData as UserProfile | null;

          if (profile && profile.is_active && isMounted) {
            setActiveSession({
              email: session.user.email || profile.full_name || "Active Administrator",
              role: profile.role,
            });
          }
        }
      } catch {
        // Ignore initialization errors on mount
      }
    }

    checkSession();
    return () => {
      isMounted = false;
    };
  }, []);

  const handleSignOutActiveSession = async () => {
    setIsLoading(true);
    try {
      await signOutAction();
    } catch {
      // ignore
    }
    try {
      const supabase = createClient();
      await supabase.auth.signOut();
    } catch {
      // ignore
    }
    if (typeof window !== "undefined") {
      try {
        localStorage.removeItem("icespot_auth_email");
      } catch {
        // ignore
      }
    }
    setActiveSession(null);
    setErrorMessage(null);
    setIsLoading(false);
  };

  const handleSignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isLocked) return;
    setErrorMessage(null);

    const normalizedEmail = email.toLowerCase().trim();

    if (!normalizedEmail) {
      setErrorMessage("Please enter your administrator email address.");
      return;
    }

    if (!password) {
      setErrorMessage("Please enter your password.");
      return;
    }

    setIsLoading(true);

    try {
      const supabase = createClient();

      // Real Supabase Auth sign-in
      const { data: authData, error: authError } = await supabase.auth.signInWithPassword({
        email: normalizedEmail,
        password
      });

      if (authError || !authData.user) {
        let message = authError?.message || "Authentication failed. Please try again.";
        if (isAuthRetryableFetchError(authError)) {
          message = AUTH_CONNECTION_ERROR;
        } else if (authError?.code === "invalid_credentials" || authError?.message === "Invalid login credentials") {
          message = "Invalid email or password. Please verify your credentials.";
        }
        setErrorMessage(message);
        setIsLoading(false);
        setIsVerified(false);
        return;
      }

      // Validate administrative profile from public.profiles
      const { data: profileData, error: profileError } = await supabase
        .from("profiles")
        .select("*")
        .eq("id", authData.user.id)
        .single();

      const profile = profileData as UserProfile | null;

      if (profileError || !profile) {
        console.error("[Icespot Auth] Profile validation failed for user:", {
          userId: authData.user.id,
          email: authData.user.email,
          error: profileError
        });
        await supabase.auth.signOut();
        setErrorMessage("No authorized profile found for this account. Access denied.");
        setIsLoading(false);
        setIsVerified(false);
        return;
      }

      if (!profile.is_active) {
        await supabase.auth.signOut();
        setErrorMessage("Your administrative account is deactivated. Please contact the factory administrator.");
        setIsLoading(false);
        setIsVerified(false);
        return;
      }

      // Store verified display email
      if (typeof window !== "undefined") {
        try {
          localStorage.setItem("icespot_auth_email", authData.user.email || normalizedEmail);
        } catch {
          // ignore
        }
      }

      // Resolve destination strictly from the database profile role
      const targetDashboard = getDashboardPathForRole(profile.role);

      if (!targetDashboard) {
        await supabase.auth.signOut();
        setErrorMessage("Your profile does not have an assigned admin dashboard role.");
        setIsLoading(false);
        setIsVerified(false);
        return;
      }

      // Verified successfully — maintain locked state throughout transition
      setIsVerified(true);
      router.push(targetDashboard);
      router.refresh();
    } catch {
      setErrorMessage(AUTH_CONNECTION_ERROR);
      setIsLoading(false);
      setIsVerified(false);
    }
  };

  return (
    <div className="admin-portal admin-sign-in min-h-screen flex flex-col justify-between text-slate-800 antialiased">
      {/* Top Header Bar */}
      <header className="w-full px-6 py-4 sm:px-10 flex items-center justify-between">
        <Link
          href="/"
          className="inline-flex items-center gap-2 text-xs font-bold text-slate-500 hover:text-[#BD1F49] uppercase tracking-wider transition-colors group"
        >
          <ArrowLeft className="w-3.5 h-3.5 transition-transform group-hover:-translate-x-0.5" />
          <span>BACK TO PUBLIC WEBSITE</span>
        </Link>

        {/* Prototype Reset Tool */}
        <button
          onClick={resetDemoData}
          type="button"
          title="Reset demo orders, dispatches, and inventory"
          className="inline-flex items-center gap-1.5 px-3 py-1 text-[11px] font-semibold text-slate-500 hover:text-slate-700 bg-white/70 hover:bg-white rounded-full border border-rose-100 shadow-sm transition-all cursor-pointer"
        >
          <RotateCcw className="w-3 h-3 text-[#E22F62]" />
          <span>Reset Demo</span>
        </button>
      </header>

      {/* Center Login Card Container */}
      <main className="flex-1 flex items-center justify-center px-4 py-4 sm:py-6">
        <div className="w-full max-w-[440px] admin-sign-in-card bg-white rounded-[26px] border overflow-hidden transition-all duration-300">
          {/* Top Rose Accent Bar */}
          <div className="admin-brand-stripe h-1.5 w-full" />

          <div className="px-6 py-7 sm:px-8 sm:py-8">
            {/* Brand Logo - Direct transparent logo without background */}
            <div className="flex justify-center mb-4">
              <Image
                src="/assets/icespot-brand-logo.png"
                alt="YouBack Icespot"
                width={160}
                height={77}
                priority
                className="h-12 sm:h-14 w-auto object-contain"
              />
            </div>

            {/* Portal Headline */}
            <h1 className="text-xl sm:text-2xl font-black text-slate-900 text-center tracking-tight">
              Youback Icespot Factory
            </h1>
            <p className="admin-overview-kicker text-[11px] font-extrabold text-center tracking-[0.18em] uppercase mt-1 mb-6">
              STAFF &amp; ADMIN PORTAL
            </p>

            {/* Error Message Alert */}
            {errorMessage && (
              <div role="alert" className="mb-4 p-3 rounded-xl bg-rose-50 border border-rose-200 text-[#BD1F49] text-xs font-medium flex items-center gap-2.5 animate-in fade-in">
                <AlertCircle className="w-4 h-4 flex-shrink-0 text-[#E22F62]" />
                <span>{errorMessage}</span>
              </div>
            )}

            {/* Active Session Detected Notice (Clear previous session or require fresh authentication; no shortcut bypass) */}
            {activeSession && !errorMessage && (
              <div className="mb-5 p-3.5 rounded-2xl bg-amber-50/90 border border-amber-200/90 text-left shadow-xs animate-in fade-in">
                <div className="flex items-center justify-between gap-2 mb-1.5">
                  <div className="flex items-center gap-1.5">
                    <AlertCircle className="w-4 h-4 text-amber-600 flex-shrink-0" />
                    <span className="text-xs font-bold text-amber-950">Active Session Detected</span>
                  </div>
                  <span className="text-[10px] font-black uppercase px-2 py-0.5 rounded-md bg-amber-200/80 text-amber-900 tracking-wider">
                    {activeSession.role.replace(/_/g, " ")}
                  </span>
                </div>
                <p className="text-[11px] text-amber-800 leading-snug">
                  An active session is detected for <strong>{activeSession.email}</strong>. Entering any protected portal requires fresh authentication. Please enter credentials below or terminate the existing session.
                </p>
                <div className="mt-3 flex items-center justify-end">
                  <button
                    type="button"
                    onClick={handleSignOutActiveSession}
                    disabled={isLocked}
                    className="py-1.5 px-3 bg-white hover:bg-slate-100 border border-amber-200 text-amber-900 text-xs font-semibold rounded-xl flex items-center gap-1.5 transition-colors cursor-pointer shadow-xs disabled:opacity-50"
                  >
                    <LogOut className="w-3.5 h-3.5 text-amber-700" />
                    <span>{isLoading ? "Signing Out..." : "Sign Out Active Session"}</span>
                  </button>
                </div>
              </div>
            )}

            {/* Sign In Form */}
            <form onSubmit={handleSignIn} className="space-y-4">
              {/* Administrator Email */}
              <div>
                <label
                  htmlFor="adminEmail"
                  className="block text-[11px] font-extrabold uppercase tracking-wider text-slate-500 mb-1.5"
                >
                  ADMINISTRATOR EMAIL
                </label>
                <div className="relative">
                  <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-slate-400">
                    <Mail className="w-4 h-4" />
                  </div>
                  <input
                    id="adminEmail"
                    type="email"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    disabled={isLocked}
                    readOnly={isLocked}
                    placeholder="admin@icespot.com"
                    autoComplete="email"
                    className="w-full pl-10 pr-4 py-2.5 bg-white border border-slate-200 rounded-xl text-sm font-medium text-slate-800 placeholder:text-slate-400 placeholder:font-normal focus:outline-none focus:border-purple-700 focus:ring-4 focus:ring-purple-900/10 disabled:bg-slate-100 disabled:text-slate-500 disabled:cursor-not-allowed disabled:border-slate-200 transition-all shadow-sm"
                  />
                </div>
              </div>

              {/* Password */}
              <div>
                <label
                  htmlFor="adminPassword"
                  className="block text-[11px] font-extrabold uppercase tracking-wider text-slate-500 mb-1.5"
                >
                  PASSWORD
                </label>
                <div className="relative">
                  <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-slate-400">
                    <Lock className="w-4 h-4" />
                  </div>
                  <input
                    id="adminPassword"
                    type={showPassword ? "text" : "password"}
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    disabled={isLocked}
                    readOnly={isLocked}
                    placeholder="••••••••••••"
                    autoComplete="current-password"
                    className="w-full pl-10 pr-11 py-2.5 bg-white border border-slate-200 rounded-xl text-sm font-medium text-slate-800 placeholder:text-slate-400 placeholder:font-normal focus:outline-none focus:border-purple-700 focus:ring-4 focus:ring-purple-900/10 disabled:bg-slate-100 disabled:text-slate-500 disabled:cursor-not-allowed disabled:border-slate-200 transition-all shadow-sm tracking-normal"
                  />
                  <button
                    type="button"
                    disabled={isLocked}
                    onClick={() => setShowPassword(!showPassword)}
                    className="absolute inset-y-0 right-0 pr-3.5 flex items-center text-slate-400 hover:text-slate-600 focus:outline-none transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-40"
                    aria-label={showPassword ? "Hide password" : "Show password"}
                  >
                    {showPassword ? (
                      <EyeOff className="w-4 h-4" />
                    ) : (
                      <Eye className="w-4 h-4" />
                    )}
                  </button>
                </div>
              </div>

              {/* Sign In Button */}
              <button
                type="submit"
                disabled={isLocked}
                className="w-full !mt-5 py-3 px-4 admin-primary text-sm font-bold rounded-xl shadow-md transition-all duration-200 flex items-center justify-center gap-2 cursor-pointer active:scale-[0.99] disabled:opacity-75 disabled:cursor-not-allowed"
              >
                {isVerified ? (
                  <>
                    <CheckCircle2 className="w-4 h-4 text-emerald-400 animate-in fade-in" />
                    <span>Credentials Verified — Entering Portal...</span>
                  </>
                ) : isLoading ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin text-slate-300" />
                    <span>Verifying Credentials...</span>
                  </>
                ) : (
                  <span>Sign In to Admin Portal</span>
                )}
              </button>
            </form>

            {/* Disclaimer Security Text */}
            <p className="text-[11px] text-slate-400 text-center leading-relaxed mt-5 pt-4 border-t border-slate-100">
              Authorized factory &amp; branch personnel only. All access attempts and
              administrative modifications are logged securely.
            </p>
          </div>
        </div>
      </main>

      {/* Down End Footer */}
      <footer className="py-4 px-4 text-center text-xs text-slate-400 font-medium">
        &copy; 2026 Youback Icespot Factory &bull; Varavoor, Thrissur, Kerala
      </footer>
    </div>
  );
}

export default function AdminLoginPage() {
  return (
    <Suspense fallback={<div className="admin-portal min-h-screen" />}>
      <LoginForm />
    </Suspense>
  );
}
