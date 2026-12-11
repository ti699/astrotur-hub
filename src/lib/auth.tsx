import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { api, ApiError, getToken, setToken } from "@/lib/api";

export interface AuthUser {
  id?: string;
  name: string;
  email: string;
  setor: string;
  role: "gestor" | "usuario" | "master";
  roleLabel: string;
  initials: string;
}

interface AuthContextValue {
  user: AuthUser | null;
  isLoading: boolean;
  login: (email: string, password: string) => Promise<{ ok: boolean; error?: string }>;
  firstAccess: (
    email: string,
    password: string,
  ) => Promise<{ ok: boolean; error?: string }>;
  register: (
    name: string,
    email: string,
    password: string,
    setor: string,
  ) => Promise<{ ok: boolean; error?: string }>;
  updateUser: (user: AuthUser) => void;
  logout: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

const STORAGE_KEY = "astrotur_user";

function saveSession(user: AuthUser | null, token: string | null) {
  if (user) localStorage.setItem(STORAGE_KEY, JSON.stringify(user));
  else localStorage.removeItem(STORAGE_KEY);
  setToken(token);
}

interface ApiUser {
  id: string;
  name: string;
  email: string;
  role: "gestor" | "usuario" | "master";
  setor: string;
}

// Mapeia roles do backend para rótulos legíveis no frontend
const formatRoleLabel = (role: "gestor" | "usuario" | "master"): string => {
  if (role === "master") return "Administrador";
  return role === "gestor" ? "Gestor" : "Usuário";
};

const toAuthUser = (u: ApiUser): AuthUser => ({
  id: u.id,
  name: u.name,
  email: u.email,
  setor: u.setor,
  role: u.role,
  roleLabel: formatRoleLabel(u.role),
  initials: u.name.trim()[0]?.toUpperCase() ?? "?",
});

interface AuthResponse {
  token: string;
  user: ApiUser;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [isLoading, setIsLoading] = useState(() => Boolean(getToken()));

  useEffect(() => {
    if (!getToken()) {
      setIsLoading(false);
      return;
    }

    let cancelled = false;
    api<{ user: ApiUser }>("/auth/me")
      .then(({ user }) => {
        if (cancelled) return;
        const authUser = toAuthUser(user);
        localStorage.setItem(STORAGE_KEY, JSON.stringify(authUser));
        setUser(authUser);
      })
      .catch((err) => {
        if (err instanceof ApiError && err.status === 401) {
          saveSession(null, null);
          setUser(null);
        }
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  async function authenticate(path: string, body: unknown) {
    try {
      const { token, user: apiUser } = await api<AuthResponse>(path, {
        method: "POST",
        body: JSON.stringify(body),
      });
      const user = toAuthUser(apiUser);
      saveSession(user, token);
      setUser(user);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "Erro inesperado." };
    }
  }

  // Rotas ajustadas para corresponder às rotas declaradas no Fastify (authRoutes)
  const login = (email: string, password: string) =>
    authenticate("/auth/login", { email, password });

  const firstAccess = (email: string, password: string) =>
    authenticate("/api/primeiro-acesso/confirmar", { email, password });

  const register = (name: string, email: string, password: string, setor: string) =>
    authenticate("/auth/cadastro", { name, email, password, setor });

  function updateUser(updatedUser: AuthUser) {
    saveSession(updatedUser, getToken());
    setUser(updatedUser);
  }

  function logout() {
    saveSession(null, null);
    setUser(null);
  }

  return (
    <AuthContext.Provider
      value={{ user, isLoading, login, firstAccess, register, updateUser, logout }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside AuthProvider");
  return ctx;
}
