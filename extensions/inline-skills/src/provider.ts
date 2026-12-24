import { fuzzyFilter, type AutocompleteItem, type AutocompleteProvider } from "@earendil-works/pi-tui";
import type { SkillCatalog, SkillRecord } from "./catalog.js";
import {
  CJK_LETTER_RE,
  findMentions,
  getActiveTriggerContext,
  RIGHT_NO_SPACE_PUNCT_RE,
  SKILL_CHAR_RE,
} from "./grammar.js";

const AT_COLLIDING_FILE_RE = /^@("?)([$＄])/;

function protectCollidingAtFileItem(item: AutocompleteItem): AutocompleteItem {
  if (item.trigger !== "@") return item;
  const match = AT_COLLIDING_FILE_RE.exec(item.value);
  if (!match) return item;
  const quote = match[1]!;
  return {
    ...item,
    value: `@${quote}./${item.value.slice(1 + quote.length)}`,
  };
}

export interface InlineSkillsAutocompleteController {
  wrap(current: AutocompleteProvider): AutocompleteProvider;
  shouldSupplementTrigger(lines: readonly string[], cursorLine: number, cursorCol: number, allowCjkAutoTrigger: boolean): boolean;
  notifyEscape(lines: readonly string[], cursorLine: number, cursorCol: number): void;
  clearEscapeSuppression(): void;
  recordRecentUse(name: string): void;
}

interface SuppressedEscapeAnchor {
  line: number;
  sigilCol: number;
  sigil: string;
  beforeSigil: string;
}

export function createAutocompleteController(catalog: SkillCatalog): InlineSkillsAutocompleteController {
  const recentOrder: string[] = [];
  let suppressedEscape: SuppressedEscapeAnchor | undefined;

  const isUniqueExactMatch = (query: string, skills: ReadonlyMap<string, SkillRecord>): boolean => {
    if (!query || !skills.has(query)) return false;
    for (const key of skills.keys()) {
      if (key !== query && key.startsWith(query)) return false;
    }
    return true;
  };

  const isSuppressedFor = (
    cursorLine: number,
    trig: ReturnType<typeof getActiveTriggerContext>,
  ): boolean => {
    if (!suppressedEscape) return false;
    if (
      !trig
      || suppressedEscape.line !== cursorLine
      || suppressedEscape.sigilCol !== trig.sigilCol
      || suppressedEscape.sigil !== trig.sigil
      || suppressedEscape.beforeSigil !== trig.beforeSigil
    ) {
      suppressedEscape = undefined;
      return false;
    }
    return true;
  };

  return {
    recordRecentUse(name: string) {
      const idx = recentOrder.indexOf(name);
      if (idx !== -1) recentOrder.splice(idx, 1);
      recentOrder.unshift(name);
    },

    clearEscapeSuppression() {
      suppressedEscape = undefined;
    },

    notifyEscape(lines: readonly string[], cursorLine: number, cursorCol: number) {
      const trig = getActiveTriggerContext(lines, cursorLine, cursorCol);
      if (trig) {
        suppressedEscape = {
          line: cursorLine,
          sigilCol: trig.sigilCol,
          sigil: trig.sigil,
          beforeSigil: trig.beforeSigil,
        };
      }
    },

    shouldSupplementTrigger(lines, cursorLine, cursorCol, allowCjkAutoTrigger) {
      const trig = getActiveTriggerContext(lines, cursorLine, cursorCol);
      if (isSuppressedFor(cursorLine, trig)) return false;
      if (!trig || !trig.needsSupplementalTrigger) return false;
      if (trig.leftIsCjkLetter && !allowCjkAutoTrigger) return false;
      const skills = catalog.snapshot();
      if (skills.size === 0) return false;
      if (isUniqueExactMatch(trig.query, skills)) return false;
      return true;
    },

    wrap(current: AutocompleteProvider): AutocompleteProvider {
      const triggerCharacters = [...new Set([...(current.triggerCharacters ?? []), "$", "＄", "￥"])];
      const ownedSkillItems = new WeakSet<AutocompleteItem>();
      const delegatedItems = new WeakSet<AutocompleteItem>();
      return {
        triggerCharacters,

        async getSuggestions(lines, cursorLine, cursorCol, options) {
          const trig = getActiveTriggerContext(lines, cursorLine, cursorCol);
          if (!trig) {
            suppressedEscape = undefined;
            const delegated = await current.getSuggestions(lines, cursorLine, cursorCol, options);
            if (!delegated) return delegated;
            if (!delegated.prefix.startsWith("@")) {
              for (const item of delegated.items) delegatedItems.add(item);
              return delegated;
            }
            const items = delegated.items.map((item) => {
              const protectedItem = protectCollidingAtFileItem(item);
              // Clone items carrying `trigger` so refusing a stale cross-source accept can clear it
              // without mutating objects cached by the wrapped provider.
              const ownedItem = protectedItem !== item ? protectedItem : (item.trigger ? { ...item } : item);
              delegatedItems.add(ownedItem);
              return ownedItem;
            });
            return { ...delegated, items };
          }

          if (!options.force && isSuppressedFor(cursorLine, trig)) {
            return null;
          }

          const skills = catalog.snapshot();
          if (skills.size === 0) return null;

          const query = trig.query;
          if (query.length > 0 && /^\d/.test(query) && ![...skills.keys()].some((k) => k.startsWith(query))) {
            return null;
          }
          if (/[A-Z]/.test(query) && ![...skills.keys()].some((k) => k.startsWith(query))) {
            return null;
          }
          if (!options.force && isUniqueExactMatch(query, skills)) {
            return null;
          }

          const draftMentions = new Set(findMentions(lines.join("\n"), skills).map((m) => m.name));
          const allSkills = [...skills.values()];
          let matched: SkillRecord[];
          if (query === "") {
            matched = allSkills;
          } else {
            const nameMatches = fuzzyFilter(allSkills, query, (s) => s.name);
            const nameSet = new Set(nameMatches);
            const descMatches = query.length >= 2
              ? allSkills.filter((s) => !nameSet.has(s) && s.description.toLowerCase().includes(query.toLowerCase()))
              : [];
            matched = [...nameMatches, ...descMatches];
          }

          const rank = (s: SkillRecord): number => {
            if (draftMentions.has(s.name)) return 90;
            if (!query) {
              const recIdx = recentOrder.indexOf(s.name);
              return recIdx >= 0 ? recIdx : (s.scope === "project" ? 20 : 30);
            }
            if (s.name === query) return 0;
            if (s.name.startsWith(query)) return 10;
            if (s.name.split("-").some((seg) => seg.startsWith(query))) return 20;
            return 30;
          };
          matched.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));

          if (matched.length === 0) return null;
          const items: AutocompleteItem[] = matched.map((s) => {
            const tags: string[] = [`[${s.scope}]`];
            if (s.manualOnly) tags.push("manual");
            if (draftMentions.has(s.name)) tags.push("(in use)");
            const desc = s.description ? `${tags.join(" · ")} ${s.description}` : tags.join(" · ");
            const item: AutocompleteItem = {
              value: `$${s.name}`,
              label: `$${s.name}`,
              description: desc,
            };
            ownedSkillItems.add(item);
            return item;
          });
          return { items, prefix: trig.prefix };
        },

        applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
          const activeTrig = getActiveTriggerContext(lines, cursorLine, cursorCol);
          if (ownedSkillItems.has(item)) {
            // Only apply a skill item while the cursor remains on the exact active skill prefix
            // (prevents stale cross-token or cross-source replacements such as `$rep @README` + Ctrl+E + Tab).
            if (!activeTrig || activeTrig.prefix !== prefix) {
              return { lines, cursorLine, cursorCol };
            }
          } else if (delegatedItems.has(item)) {
            // Never apply a stale delegated item once the cursor moved onto a `$skill` trigger.
            if (activeTrig) {
              // Clear trigger on our cloned ephemeral item so Pi's Editor.insertCompletion does not
              // strip the leading `@` or record a bogus `removedTrigger` when refusing the stale item.
              if (item.trigger) delete (item as { trigger?: string }).trigger;
              return { lines, cursorLine, cursorCol };
            }
            return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
          }
          if (prefix.startsWith("$") || prefix.startsWith("＄") || prefix.startsWith("￥")) {
            suppressedEscape = undefined;
            const line = lines[cursorLine] ?? "";
            const beforePrefix = line.slice(0, cursorCol - prefix.length);
            let rawTailEnd = cursorCol;
            while (rawTailEnd < line.length && SKILL_CHAR_RE.test(line[rawTailEnd]!)) rawTailEnd++;
            // Preserve trailing sentence punctuation (e.g. `Use $lo.` -> `Use $log-analyzer.`),
            // while still replacing mid-token fragments like `$re|-old`.
            const rawTail = line.slice(cursorCol, rawTailEnd);
            const trimmedTailLen = rawTail.replace(/[._-]+$/, "").length;
            const afterToken = line.slice(cursorCol + trimmedTailLen);
            const nextChar = afterToken[0];
            const needsSpace =
              nextChar === undefined
                ? true
                : !RIGHT_NO_SPACE_PUNCT_RE.test(nextChar) && !CJK_LETTER_RE.test(nextChar);
            const inserted = needsSpace ? `${item.value} ` : item.value;
            const newLines = [...lines];
            newLines[cursorLine] = `${beforePrefix}${inserted}${afterToken}`;
            return {
              lines: newLines,
              cursorLine,
              cursorCol: beforePrefix.length + inserted.length,
            };
          }
          return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
        },

        shouldTriggerFileCompletion(lines, cursorLine, cursorCol) {
          if (getActiveTriggerContext(lines, cursorLine, cursorCol)) return true;
          return current.shouldTriggerFileCompletion?.(lines, cursorLine, cursorCol) ?? true;
        },
      };
    },
  };
}
