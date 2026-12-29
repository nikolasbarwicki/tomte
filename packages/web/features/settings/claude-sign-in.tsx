import {
  ClaudeLongLivedToken,
  type ClaudeGatewayAuth,
  type ModelProvider,
} from "@tomte/contract/api";
import { useActionState, useState, useTransition } from "react";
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

const AUTH_LABEL: Record<ClaudeGatewayAuth, string> = {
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
export function SignIn({
  provider: p,
  onChange,
}: {
  provider: ModelProvider;
  onChange: () => void;
}) {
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
        {p.status !== "connected" && p.connect && (
          <p className="text-muted-foreground text-xs break-words">{p.connect}</p>
        )}
        <div>
          <Button
            variant="outline"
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
export function SshCommand({ command }: { command: string }) {
  return (
    <div className="flex flex-col gap-2 border-t pt-3">
      <span className="text-xs font-medium">SSH command: sign in from a terminal on the host</span>
      <code className="bg-muted rounded-md p-2 font-mono text-xs break-words">{command}</code>
      <MethodNotes notes={METHOD_NOTES.sshCommand} />
    </div>
  );
}

/** The form that sets a long-lived token. The token is sent once and never shown again. */
export function PasteToken({ onChange }: { onChange: () => void }) {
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
    <form action={submit} className="border-t pt-3">
      <FieldGroup className="gap-3">
        <span className="text-xs font-medium">
          Paste a long-lived token: run <span className="font-mono">claude setup-token</span> on a
          computer where you are signed in to Claude
        </span>
        <MethodNotes notes={METHOD_NOTES.longLivedToken} />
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
export function LongLivedToken({
  rejected,
  onChange,
}: {
  rejected: boolean;
  onChange: () => void;
}) {
  const [removing, startRemoving] = useTransition();
  return (
    <div className="flex flex-col gap-2 border-t pt-3">
      <div className="flex items-center gap-2">
        <p className="min-w-0 flex-1 text-sm break-words">
          {rejected ? "Long-lived token rejected by Claude" : "Long-lived token in use"}
        </p>
        <Button
          variant="outline"
          size="sm"
          disabled={removing}
          onClick={() =>
            startRemoving(async () => {
              if (await removeClaudeLongLivedToken()) onChange();
            })
          }
        >
          {removing && <Spinner data-icon="inline-start" />}
          Remove
        </Button>
      </div>
      {rejected && (
        <p className="text-destructive text-xs break-words">
          Bots cannot run on it. Remove it, then paste a new one from{" "}
          <span className="font-mono">claude setup-token</span>.
        </p>
      )}
      <MethodNotes notes={METHOD_NOTES.longLivedToken} />
    </div>
  );
}

/** The custom provider in use with its Remove button, or the form that sets one. The token is sent once and never shown again. */
export function CustomProvider({
  provider: p,
  onChange,
}: {
  provider: ModelProvider;
  onChange: () => void;
}) {
  const [baseUrl, setBaseUrl] = useState("");
  const [auth, setAuth] = useState<ClaudeGatewayAuth>("bearer");
  const [token, setToken] = useState("");
  const [removing, startRemoving] = useTransition();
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
      <div className="flex flex-col gap-2 border-t pt-3">
        <div className="flex items-center gap-2">
          <p className="min-w-0 flex-1 text-sm break-words">
            Custom provider: <span className="font-mono text-xs">{p.gateway.baseUrl}</span> (
            {AUTH_LABEL[p.gateway.auth]})
          </p>
          <Button
            variant="outline"
            size="sm"
            disabled={removing}
            onClick={() =>
              startRemoving(async () => {
                if (await removeClaudeGateway()) onChange();
              })
            }
          >
            {removing && <Spinner data-icon="inline-start" />}
            Remove
          </Button>
        </div>
        <MethodNotes notes={METHOD_NOTES.customProvider} />
      </div>
    );

  return (
    <form action={submit} className="border-t pt-3">
      <FieldGroup className="gap-3">
        <span className="text-xs font-medium">
          Custom provider: your own gateway or an Anthropic-compatible API, used instead of the
          sign-in
        </span>
        <MethodNotes notes={METHOD_NOTES.customProvider} />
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
