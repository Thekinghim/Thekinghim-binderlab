"use client";

/**
 * Sidhuvudet i helskärmschatten: "Nytt samtal" och (på telefonen) arket Samtal med tidigare
 * samtal och det som står i sidokolumnen på datorn (förslag, läget). Listan över samtal står
 * också i sidokolumnen (ConversationList).
 */

import Link from "next/link";
import { useState, type ReactNode } from "react";

import { useAssistantChat } from "@/components/assistant/chat-context";
import { Button } from "@/components/v2/button";
import { Sheet } from "@/components/v2/sheet";
import { usePhone } from "@/components/v2/use-media";
import { formatInt, formatRelative } from "@/lib/format";
import type { ConversationListItem } from "@/server/assistant/log";

import { useNewConversation } from "./chat-screen";

export function ConversationList({
  items,
  onPick,
}: {
  items: readonly ConversationListItem[];
  onPick?: () => void;
}) {
  const shared = useAssistantChat();
  const current = shared?.conversation.conversationId ?? null;
  if (items.length === 0) {
    return <p className="text-v2-sm text-v2-mute">Inga tidigare samtal än.</p>;
  }
  return (
    <ul className="ai-convs">
      {items.map((c) => (
        <li key={c.id}>
          <Link
            href={`/assistent?samtal=${c.id}`}
            prefetch={false}
            scroll={false}
            aria-current={c.id === current ? "true" : undefined}
            onClick={onPick}
          >
            <b>{c.title || "Samtal"}</b>
            <small>
              {formatInt(c.questions)} {c.questions === 1 ? "fråga" : "frågor"} ·{" "}
              {formatRelative(new Date(c.updatedAt))}
            </small>
          </Link>
        </li>
      ))}
    </ul>
  );
}

const ICON_NEW = "M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z";
const ICON_LIST = "M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01";

function Ico({ d }: { d: string }) {
  return (
    <svg
      width="17"
      height="17"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={d} />
    </svg>
  );
}

export function ChatTools({
  conversations,
  children,
}: {
  conversations: readonly ConversationListItem[];
  /** Sidokolumnens innehåll (förslag, läget), för arket på telefonen. */
  children?: ReactNode;
}) {
  const phone = usePhone();
  const [open, setOpen] = useState(false);
  const fresh = useNewConversation();
  return (
    <>
      {fresh.hasTurns ? (
        <Button
          icon
          variant="quiet"
          aria-label="Nytt samtal"
          title="Nytt samtal"
          onClick={fresh.start}
          disabled={fresh.busy}
        >
          <Ico d={ICON_NEW} />
        </Button>
      ) : null}
      {phone ? (
        <Sheet
          open={open}
          onOpenChange={setOpen}
          title="Samtal"
          trigger={
            <Button icon variant="quiet" aria-label="Tidigare samtal" title="Tidigare samtal">
              <Ico d={ICON_LIST} />
            </Button>
          }
          footer={
            <Button
              variant="act"
              size="lg"
              className="w-full"
              onClick={() => {
                setOpen(false);
                fresh.start();
              }}
            >
              Nytt samtal
            </Button>
          }
        >
          <div className="flex flex-col gap-6 pb-2">
            <ConversationList items={conversations} onPick={() => setOpen(false)} />
            {children}
          </div>
        </Sheet>
      ) : null}
    </>
  );
}
