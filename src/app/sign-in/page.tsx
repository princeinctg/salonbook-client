"use client";

import { apiRequest, resolveGoogleSignInUrl } from "@/lib/api";
import React, { useState, Suspense, useRef } from "react";
import Link from "next/link";
import Image from "next/image";
import { useRouter, useSearchParams } from "next/navigation";
import { toast } from "sonner";
import { Mail, Lock, ArrowRight, ShieldCheck, User } from "lucide-react";
import { useAuth } from "@/context/AuthContext";

function SignInContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const redirect = searchParams.get("redirect") || "";

  const { login, refreshSession } = useAuth();

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const oauthHandled = useRef(false);
  const oauthErrorShown = useRef(false);

  const isSafeInternalPath = (value: string | null) =>
    !!value && value.startsWith("/") && !value.startsWith("//");

  // Check for Google OAuth callback parameters on page load
  React.useEffect(() => {
    const errorParam = searchParams.get("error");

    if (errorParam && !oauthErrorShown.current) {
      oauthErrorShown.current = true;
      toast.error(errorParam);

      // Remove the error from the URL so re-renders, refreshes and back
      // navigation cannot replay the same toast.
      if (typeof window !== "undefined") {
        const params = new URLSearchParams(window.location.search);
        params.delete("error");
        const query = params.toString();
        window.history.replaceState(
          {},
          "",
          `${window.location.pathname}${query ? `?${query}` : ""}${window.location.hash}`
        );
      }
    }

    if (oauthHandled.current) return;

    const googleSuccess = searchParams.get("google") === "success";
    const tokenParam = searchParams.get("token");
    const userParam = searchParams.get("user");
    if (!googleSuccess && !(tokenParam && userParam)) return;
    oauthHandled.current = true;

    // Strip OAuth parameters from the URL so refreshes and back navigation
    // cannot replay them. `redirect` is captured in this closure already.
    if (typeof window !== "undefined") {
      const params = new URLSearchParams(window.location.search);
      params.delete("google");
      params.delete("token");
      params.delete("user");
      params.delete("redirect");
      const query = params.toString();
      window.history.replaceState(
        {},
        "",
        `${window.location.pathname}${query ? `?${query}` : ""}${window.location.hash}`
      );
    }

    (async () => {
      try {
        if (tokenParam && userParam) {
          // Older servers still send the token in the URL. Store it, but
          // never trust the user/role from the URL: refreshSession() verifies
          // against GET /auth/profile and the verified user wins.
          let parsedUser: any = null;
          try {
            parsedUser = JSON.parse(userParam);
          } catch {
            parsedUser = null;
          }
          if (!parsedUser) throw new Error("Invalid Google response");
          login(tokenParam, parsedUser, { redirect: false });
        }
        const verifiedUser = await refreshSession();
        if (!verifiedUser) {
          toast.error("Google sign-in could not be completed. Please try again.");
          return;
        }
        toast.success("Google authentication successful!");
        const destination = isSafeInternalPath(redirect)
          ? (redirect as string)
          : verifiedUser.role === "admin"
          ? "/dashboard/admin"
          : "/dashboard/customer";
        router.replace(destination);
      } catch (err) {
        console.error("Failed to complete Google sign-in", err);
        toast.error("Google sign-in could not be completed. Please try again.");
      }
    })();
  }, [searchParams, login, refreshSession, redirect, router]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);

    try {
      const data = await apiRequest<{ token: string; user: any }>("/auth/signin", {
        method: "POST",
        body: JSON.stringify({ email, password }),
        // Auth endpoints must not carry a stale stored token.
        auth: false,
      });

      if (!data?.token || !data?.user) {
        throw new Error("Invalid sign-in response");
      }

      toast.success("Welcome back!");
      // login() navigates to the role dashboard itself; only navigate
      // separately when an explicit safe redirect was requested.
      login(data.token, data.user, { redirect: !isSafeInternalPath(redirect) });

      if (isSafeInternalPath(redirect)) {
        router.push(redirect as string);
      }
    } catch (err: any) {
      toast.error(err?.message || "Failed to sign in");
    } finally {
      setLoading(false);
    }
  };

  // Demo buttons auto-fill the evaluation credentials into the form,
  // then sign in through the normal credential flow.
  const handleDemoLogin = async (role: "customer" | "admin") => {
    const demoEmail = role === "admin" ? "admin@salonbook.com" : "customer@salonbook.com";
    const demoPassword = role === "admin" ? "Admin123" : "Customer123";
    setEmail(demoEmail);
    setPassword(demoPassword);
    setLoading(true);
    try {
      await new Promise((resolve) => setTimeout(resolve, 600));
      const data = await apiRequest("/auth/signin", {
        method: "POST",
        auth: false,
        body: JSON.stringify({ email: demoEmail, password: demoPassword }),
      });
      if (!data?.token || !data?.user) {
        throw new Error("Demo login is not available right now.");
      }
      toast.success(
        role === "admin" ? "Signed in as Demo Admin" : "Signed in as Demo Customer"
      );
      login(data.token, data.user);
    } catch (err: any) {
      toast.error(err?.message || "Demo login is not available right now.");
    } finally {
      setLoading(false);
    }
  };

  const handleGoogleSignIn = async () => {
    // Initiate Real Google OAuth 2.0 Flow. A top-level navigation cannot
    // fail over mid-flight, so the backend (Render primary, Railway backup)
    // is chosen with a short health check first. Let the API pick the
    // role-based dashboard unless a safe path was requested.
    window.location.href = await resolveGoogleSignInUrl({
      returnTo: window.location.origin,
      redirect: isSafeInternalPath(redirect) ? (redirect as string) : undefined,
    });
  };

  return (
    <div className="min-h-screen py-16 flex items-center justify-center px-4 sm:px-6 lg:px-8">
      <div className="max-w-md w-full bg-white p-8 sm:p-10 rounded-3xl shadow-xl border border-[#E8C5A8]/50 space-y-6">
        {/* SalonBook Brand Logo */}
        <div className="flex flex-col items-center justify-center space-y-2">
          <div className="relative h-12 w-48">
            <Image
              src="/images/salonbook-logo.png"
              alt="SalonBook Logo"
              fill
              className="object-contain"
              priority
            />
          </div>
          <h2 className="text-xl font-serif font-bold text-[#201C1B]">Sign In to SalonBook</h2>
          <p className="text-xs text-gray-500">Access your appointments or manage operations</p>
        </div>

        {/* Demo role shortcuts (server-issued sessions, no credentials here) */}
        <div className="bg-[#FAF6F2] p-3 rounded-2xl border border-[#E8C5A8]/40 flex gap-2">
          <button
            type="button"
            onClick={() => handleDemoLogin("customer")}
            disabled={loading}
            className="flex-1 py-1.5 px-2 rounded-xl bg-white text-xs font-semibold text-[#201C1B] border border-gray-200 hover:border-[#C98573] transition-colors flex items-center justify-center disabled:opacity-60"
          >
            <User className="w-3.5 h-3.5 mr-1 text-[#C98573]" />
            Customer Demo
          </button>
          <button
            type="button"
            onClick={() => handleDemoLogin("admin")}
            disabled={loading}
            className="flex-1 py-1.5 px-2 rounded-xl bg-white text-xs font-semibold text-[#201C1B] border border-gray-200 hover:border-[#C98573] transition-colors flex items-center justify-center disabled:opacity-60"
          >
            <ShieldCheck className="w-3.5 h-3.5 mr-1 text-[#C98573]" />
            Admin Demo
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="block text-xs font-semibold text-gray-700 mb-1">Email Address</label>
            <div className="relative">
              <Mail className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="name@example.com"
                className="w-full pl-10 pr-4 py-2.5 rounded-xl border border-gray-200 text-sm focus:outline-none focus:border-[#C98573]"
              />
            </div>
          </div>

          <div>
            <label className="block text-xs font-semibold text-gray-700 mb-1">Password</label>
            <div className="relative">
              <Lock className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
              <input
                type="password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
                className="w-full pl-10 pr-4 py-2.5 rounded-xl border border-gray-200 text-sm focus:outline-none focus:border-[#C98573]"
              />
            </div>
          </div>

          <button
            type="submit"
            disabled={loading}
            className="w-full bg-[#C98573] hover:bg-[#B86B57] text-white py-3 rounded-xl font-semibold text-sm transition-all shadow-md disabled:opacity-60 flex items-center justify-center space-x-2"
          >
            <span>{loading ? "Authenticating..." : "Sign In"}</span>
            <ArrowRight className="w-4 h-4" />
          </button>
        </form>

        <div className="relative my-4">
          <div className="absolute inset-0 flex items-center">
            <div className="w-full border-t border-gray-200" />
          </div>
          <div className="relative flex justify-center text-xs uppercase">
            <span className="bg-white px-2 text-gray-400">Or continue with</span>
          </div>
        </div>

        <button
          onClick={handleGoogleSignIn}
          type="button"
          disabled={loading}
          className="w-full border border-gray-200 hover:bg-gray-50 text-gray-700 py-2.5 rounded-xl text-sm font-medium transition-colors flex items-center justify-center space-x-2"
        >
          <svg className="w-4 h-4" viewBox="0 0 24 24">
            <path
              fill="#4285F4"
              d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
            />
            <path
              fill="#34A853"
              d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
            />
            <path
              fill="#FBBC05"
              d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z"
            />
            <path
              fill="#EA4335"
              d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z"
            />
          </svg>
          <span>Continue with Google</span>
        </button>

        <p className="text-center text-xs text-gray-500">
          Don't have an account yet?{" "}
          <Link href="/sign-up" className="text-[#C98573] font-semibold hover:underline">
            Sign Up
          </Link>
        </p>
      </div>
    </div>
  );
}

export default function SignInPage() {
  return (
    <Suspense fallback={<div className="min-h-screen flex items-center justify-center text-gray-400">Loading sign-in...</div>}>
      <SignInContent />
    </Suspense>
  );
}
