import {
  ClaudeLongLivedToken,
  type ClaudeGatewayAuth,
  type ModelProvider,
} from "@tomte/contract/api";
import { useActionState, useState, useTransition, type ReactNode } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";

import {
  cancelClaudeLogin,
  removeClaudeGateway,
  removeClaudeLongLivedToken,
  setClaudeGateway,
  setClaudeLongLivedToken,
  startClaudeLogin,
  submitClaudeLoginCode,
} from "./api.ts";
import { MethodNotes } from "./method-notes.tsx";
import type { Provider } from "./provider-state.ts";
import { SetupHint } from "./setup-hint.tsx";

export const AUTH_LABEL: Record<ClaudeGatewayAuth, string> = {
  bearer: "Bearer token",
  api_key: "API key",
};
const AUTHS = Object.entries(AUTH_LABEL).map(([value, label]) => ({ value, label }));
const isAuth = (v: string): v is ClaudeGatewayAuth => v in AUTH_LABEL;

/** How the other ways of using Claude are billed and what their terms say; the sign-in's own lines come with the provider. */
const METHOD_NOTES = {
  longLivedToken: {
    billing: "Billed to your Claude plan, like signing in: bots use its session and weekly limits.",
    terms:
      "Terms risk: the same as signing in, and the token is a credential of your account that stays valid until it expires or you revoke it. Anthropic's consumer terms restrict automated access (a bot or a script) unless Anthropic permits it; whether running bots on your plan is covered is your decision.",
  },
  sshCommand: {
    billing: "Billed to your Claude plan, like signing in: bots use its session and weekly limits.",
    terms:
      "Terms risk: the same as signing in. The sign-in happens in a terminal on the host, so no code or token passes through this page.",
  },
  customProvider: {
    billing: "Billed by your provider for what bots use, not to a Claude plan.",
    terms:
      "Terms risk: your provider's terms apply, not Anthropic's consumer terms. Check that they allow how you use it.",
  },
} as const;

type Method = "account" | "token" | "ssh" | "gateway";

const methodInUse = (p: ModelProvider): Method =>
  p.gateway ? "gateway" : p.longLivedToken ? "token" : "account";

/** The billing and terms lines of a way to use Claude. */
const notesOf = (p: ModelProvider, method: Method) =>
  ({
    account: p.notes,
    token: METHOD_NOTES.longLivedToken,
    ssh: METHOD_NOTES.sshCommand,
    gateway: METHOD_NOTES.customProvider,
  })[method];

/** The billing and terms lines of what a provider runs on now. */
export const notesInUse = (p: ModelProvider) => notesOf(p, methodInUse(p));

/**
 * The ways to use Claude, one shown at a time. The custom provider goes before a long-lived token, and that before the sign-in, so
 * a way that would have no effect says what to remove first.
 */
export function ClaudeSignIn({
  provider: p,
  onChange,
}: {
  provider: Provider;
  onChange: () => void;
}) {
  const inUse = methodInUse(p);
  const [method, setMethod] = useState<Method>(inUse);
  const methods: { id: Method; label: string }[] = [
    { id: "account", label: "Claude account" },
    { id: "token", label: "Long-lived token" },
    ...(p.loginCommand ? [{ id: "ssh", label: "SSH command" } as const] : []),
    { id: "gateway", label: "Custom provider" },
  ];
  const first =
    method === "gateway" || method === inUse
      ? undefined
      : inUse === "gateway"
        ? "custom provider"
        : inUse === "token"
          ? "long-lived token"
          : undefined;

  const form = () => {
    switch (method) {
      case "account":
        return <SignIn provider={p} onChange={onChange} />;
      case "token":
        return p.longLivedToken ? (
          <LongLivedToken rejected={p.tokenRejected} onChange={onChange} />
        ) : (
          <PasteToken onChange={onChange} />
        );
      case "ssh":
        return p.loginCommand && <SshCommand command={p.loginCommand} />;
      case "gateway":
        return <CustomProvider provider={p} onChange={onChange} />;
    }
  };

  return (
    <div className="grid grid-cols-1 gap-4">
      <ToggleGroup
        size="sm"
        variant="outline"
        spacing={1}
        className="flex-wrap"
        aria-label="How Claude signs in"
        value={[method]}
        onValueChange={(values: string[]) => {
          const next = methods.find((m) => m.id === values[0]);
          if (next) setMethod(next.id);
        }}
      >
        {methods.map((m) => (
          <ToggleGroupItem key={m.id} value={m.id} className="px-2.5 text-xs">
            {m.label}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      {first ? (
        <p className="text-muted-foreground text-sm">
          Bots use the {first} now. Remove it first to use this instead.
        </p>
      ) : (
        <>
          {form()}
          {/* What a working sign-in costs is said above, with the connection. */}
          {!(p.status === "connected" && method === inUse) && (
            <MethodNotes notes={notesOf(p, method)} />
          )}
        </>
      )}
    </div>
  );
}

/** The billing variables the host started with and does not pass on, with what to do instead. */
export function IgnoredEnv({ names }: { names: string[] }) {
  if (names.length === 0) return null;
  return (
    <div
      role="note"
      data-ignored-env={names.join(" ")}
      className="bg-muted/50 flex flex-col gap-1 rounded-lg p-3 text-sm"
    >
      <p className="break-words">
        Ignored in this host's environment:{" "}
        {names.map((n, i) => (
          <span key={n}>
            {i > 0 && ", "}
            <span className="font-mono text-xs">{n}</span>
          </span>
        ))}
        .
      </p>
      <p className="text-muted-foreground text-xs">
        Bots never use these, so nothing is billed through them by accident. To sign in, use Sign
        in. To bill by API on purpose, use the custom provider.
      </p>
    </div>
  );
}

/** The sign-in button, and while a sign-in waits, its page and the code field. */
function SignIn({ provider: p, onChange }: { provider: ModelProvider; onChange: () => void }) {
  const [starting, startStarting] = useTransition();
  const [code, setCode] = useState("");
  const [failure, submit, busy] = useActionState(async () => {
    const reason = await submitClaudeLoginCode(code);
    if (reason !== undefined) return reason;
    setCode("");
    toast.success(`${p.name} is signed in`);
    onChange();
    return "";
  }, "");
  const error = busy ? "" : failure;

  if (!p.login)
    return (
      <div className="flex flex-col gap-2">
        {p.status !== "connected" && p.connect && <SetupHint text={p.connect} />}
        <div>
          <Button
            variant={p.status === "connected" ? "outline" : "default"}
            size="sm"
            disabled={starting}
            onClick={() =>
              startStarting(async () => {
                if ((await startClaudeLogin()) !== undefined) onChange();
              })
            }
          >
            {starting && <Spinner data-icon="inline-start" />}
            {p.status === "connected" ? "Sign in again" : "Sign in"}
          </Button>
        </div>
      </div>
    );

  return (
    <form action={submit} className="bg-muted/50 rounded-lg p-3">
      <FieldGroup className="gap-3">
        <p className="text-sm break-words">
          Open{" "}
          <a href={p.login.url} target="_blank" rel="noreferrer" className="underline">
            the {p.name} sign-in page
          </a>
          , then paste the code it shows. A sign-in finished in this computer's browser shows here
          on its own.
        </p>
        <Field data-invalid={!!error || undefined}>
          <FieldLabel htmlFor="claude-login-code">Code</FieldLabel>
          <div className="flex items-center gap-2">
            <Input
              id="claude-login-code"
              autoComplete="off"
              aria-invalid={!!error || undefined}
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
            <Button type="submit" size="sm" disabled={busy || !code.trim()}>
              {busy && <Spinner data-icon="inline-start" />}
              Submit
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => void cancelClaudeLogin().then(onChange)}
            >
              Cancel
            </Button>
          </div>
          {error && <FieldError>{error}</FieldError>}
        </Field>
      </FieldGroup>
    </form>
  );
}

/** The command that signs the host in from a terminal on it. */
function SshCommand({ command }: { command: string }) {
  return (
    <div className="flex flex-col gap-2">
      <p className="text-sm">Sign in from a terminal on the host:</p>
      <code className="bg-muted rounded-md p-2 font-mono text-xs break-words">{command}</code>
    </div>
  );
}

/** The form that sets a long-lived token. The token is sent once and never shown again. */
function PasteToken({ onChange }: { onChange: () => void }) {
  const [token, setToken] = useState("");
  const [, submit, busy] = useActionState(async () => {
    const reason = await setClaudeLongLivedToken(token);
    setToken("");
    onChange();
    if (reason !== undefined) toast.error(reason);
    else toast.success("Long-lived token saved");
    return "";
  }, "");
  const shape = token.trim() ? ClaudeLongLivedToken.safeParse({ token }) : undefined;
  const invalid = shape?.success === false ? shape.error.issues[0]?.message : undefined;

  return (
    <form action={submit}>
      <FieldGroup className="gap-3">
        <p className="text-sm">
          Run <span className="font-mono text-xs">claude setup-token</span> on a computer where you
          are signed in to Claude, then paste the token it prints.
        </p>
        <Field data-invalid={invalid !== undefined}>
          <FieldLabel htmlFor="claude-long-lived-token">Token</FieldLabel>
          <div className="flex items-center gap-2">
            <Input
              id="claude-long-lived-token"
              type="password"
              autoComplete="off"
              aria-invalid={invalid !== undefined}
              value={token}
              onChange={(e) => setToken(e.target.value)}
            />
            <Button
              type="submit"
              size="sm"
              disabled={busy || !token.trim() || invalid !== undefined}
            >
              {busy && <Spinner data-icon="inline-start" />}
              Save
            </Button>
          </div>
          {invalid !== undefined && <FieldError>{invalid}</FieldError>}
        </Field>
      </FieldGroup>
    </form>
  );
}

/** The long-lived token in use, with its Remove button. The token itself is never shown. */
function LongLivedToken({ rejected, onChange }: { rejected: boolean; onChange: () => void }) {
  return (
    <div className="flex flex-col gap-2">
      <InUse remove={removeClaudeLongLivedToken} onChange={onChange}>
        {rejected ? "Long-lived token rejected by Claude" : "Long-lived token in use"}
      </InUse>
      {rejected && (
        <p className="text-destructive text-xs break-words">
          Bots cannot run on it. Remove it, then paste a new one from{" "}
          <span className="font-mono">claude setup-token</span>.
        </p>
      )}
    </div>
  );
}

/** What Claude runs on instead of the sign-in, with the button that goes back to it. */
function InUse({
  remove,
  onChange,
  children,
}: {
  remove: () => Promise<boolean>;
  onChange: () => void;
  children: ReactNode;
}) {
  const [removing, startRemoving] = useTransition();
  return (
    <div className="flex items-center gap-2">
      <p className="min-w-0 flex-1 text-sm break-words">{children}</p>
      <Button
        variant="outline"
        size="sm"
        disabled={removing}
        onClick={() =>
          startRemoving(async () => {
            if (await remove()) onChange();
          })
        }
      >
        {removing && <Spinner data-icon="inline-start" />}
        Remove
      </Button>
    </div>
  );
}

/** The custom provider in use with its Remove button, or the form that sets one. The token is sent once and never shown again. */
function CustomProvider({
  provider: p,
  onChange,
}: {
  provider: ModelProvider;
  onChange: () => void;
}) {
  const [baseUrl, setBaseUrl] = useState("");
  const [auth, setAuth] = useState<ClaudeGatewayAuth>("bearer");
  const [token, setToken] = useState("");
  const [failure, submit, busy] = useActionState(async () => {
    const reason = await setClaudeGateway({ baseUrl, auth, token });
    if (reason !== undefined) return reason;
    setToken("");
    toast.success("Custom provider saved");
    onChange();
    return "";
  }, "");
  const error = busy ? "" : failure;

  if (p.gateway)
    return (
      <InUse remove={removeClaudeGateway} onChange={onChange}>
        Custom provider: <span className="font-mono text-xs">{p.gateway.baseUrl}</span> (
        {AUTH_LABEL[p.gateway.auth]})
      </InUse>
    );

  return (
    <form action={submit}>
      <FieldGroup className="gap-3">
        <p className="text-sm">
          Your own gateway or an Anthropic-compatible API, used instead of the sign-in.
        </p>
        <Field>
          <FieldLabel htmlFor="claude-gateway-url">Base URL</FieldLabel>
          <Input
            id="claude-gateway-url"
            type="url"
            placeholder="https://gateway.example.com"
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="claude-gateway-auth">Authentication</FieldLabel>
          <Select items={AUTHS} value={auth} onValueChange={(v) => v && isAuth(v) && setAuth(v)}>
            <SelectTrigger id="claude-gateway-auth" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {AUTHS.map((a) => (
                <SelectItem key={a.value} value={a.value}>
                  {a.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Field data-invalid={!!error || undefined}>
          <FieldLabel htmlFor="claude-gateway-token">Token</FieldLabel>
          <div className="flex items-center gap-2">
            <Input
              id="claude-gateway-token"
              type="password"
              autoComplete="off"
              aria-invalid={!!error || undefined}
              value={token}
              onChange={(e) => setToken(e.target.value)}
            />
            <Button type="submit" size="sm" disabled={busy || !baseUrl.trim() || !token.trim()}>
              {busy && <Spinner data-icon="inline-start" />}
              Save
            </Button>
          </div>
          {error && <FieldError>{error}</FieldError>}
        </Field>
      </FieldGroup>
    </form>
  );
}
