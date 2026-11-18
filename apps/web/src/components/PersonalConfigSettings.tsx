import { Trans, useLingui } from "@lingui/react/macro";
import { PERSONAL_CONFIG_TEMPLATE } from "@rakazo/core";
import { Button, Textarea } from "@rakazo/ui-web";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useSpaceQueries } from "../lib/query";
import { useSpaceRpc } from "../lib/space-rpc";
import { errorText } from "../lib/user-error";

/**
 * The person's own config: MCP servers, skills, plugins, marketplaces and git keys in the server
 * file's format, applied to their account only. Saving validates it and applies it right away.
 */
export function PersonalConfigSettings() {
  const { t } = useLingui();
  const rpc = useSpaceRpc();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const options = queries.personalConfig.get.queryOptions();
  const query = useQuery({ ...options, refetchOnMount: "always" });
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const stored = query.data?.text ?? "";
  const initial = stored || PERSONAL_CONFIG_TEMPLATE;
  const text = draft ?? initial;
  const changed = draft !== null && draft !== initial;

  useEffect(() => {
    if (!changed) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [changed]);

  async function save() {
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      const result = await rpc.personalConfig.save({ text });
      queryClient.setQueryData(options.queryKey, result);
      setDraft(null);
      setSaved(true);
      // What the config installs shows in Integrations and Skills, and its marketplaces in browse.
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queries.capabilities.key() }),
        queryClient.invalidateQueries({ queryKey: queries.marketplace.key() }),
        queryClient.invalidateQueries({ queryKey: queries.mcp.key() }),
      ]);
    } catch (err) {
      setError(errorText(err, t`Could not save your config`));
    } finally {
      setSaving(false);
    }
  }

  const problems = query.data?.problems ?? [];
  return (
    <div data-testid="personal-config" className="space-y-4">
      <p className="text-body-sm text-muted-foreground">
        <Trans>
          MCP servers, skills, plugins, marketplaces and git keys for your account only, in the same
          format as the server's rakazo.jsonc. Keys you connected in Integrations (for example Azure
          DevOps) are used for their server automatically.
        </Trans>
      </p>
      <Textarea
        aria-label={t`My config`}
        data-testid="personal-config-text"
        value={text}
        spellCheck={false}
        disabled={query.isLoading}
        onChange={(event) => {
          setDraft(event.target.value);
          setSaved(false);
        }}
        onKeyDown={(event) => {
          // Tab indents instead of leaving the editor; Shift+Tab still moves focus back.
          if (event.key !== "Tab" || event.shiftKey) return;
          event.preventDefault();
          const target = event.currentTarget;
          const { selectionStart, selectionEnd } = target;
          const next = `${text.slice(0, selectionStart)}  ${text.slice(selectionEnd)}`;
          setDraft(next);
          requestAnimationFrame(() => {
            target.selectionStart = target.selectionEnd = selectionStart + 2;
          });
        }}
        className="min-h-[28rem] font-mono text-body-sm leading-relaxed"
        dir="ltr"
      />
      {error ? (
        <p
          role="alert"
          data-testid="personal-config-error"
          className="text-body-sm text-destructive"
        >
          {error}
        </p>
      ) : null}
      {problems.length ? (
        <div
          data-testid="personal-config-problems"
          className="space-y-1 rounded-xl border border-amber-500/40 bg-amber-500/5 p-3 text-body-sm"
        >
          <p className="font-medium">
            <Trans>Saved, but some of it could not be applied yet:</Trans>
          </p>
          <ul className="list-disc ps-5 text-muted-foreground">
            {problems.map((problem) => (
              <li key={problem} className="break-words">
                {problem}
              </li>
            ))}
          </ul>
        </div>
      ) : saved ? (
        <p data-testid="personal-config-saved" className="text-body-sm text-muted-foreground">
          <Trans>Saved and applied. Your bots use it from their next message.</Trans>
        </p>
      ) : null}
      <div className="flex items-center gap-2">
        <Button onClick={() => void save()} disabled={saving || query.isLoading || !changed}>
          {saving ? <Trans>Saving…</Trans> : <Trans>Save</Trans>}
        </Button>
        {changed ? (
          <Button variant="ghost" onClick={() => setDraft(null)} disabled={saving}>
            <Trans>Discard changes</Trans>
          </Button>
        ) : null}
        {!changed && stored ? (
          <Button variant="ghost" onClick={() => void save()} disabled={saving}>
            <Trans>Apply again</Trans>
          </Button>
        ) : null}
      </div>
    </div>
  );
}
