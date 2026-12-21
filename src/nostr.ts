import {
  Relay,
  SimplePool,
  getPublicKey,
  finalizeEvent,
  nip19,
} from "nostr-tools";
import type { NostrEvent } from "nostr-tools";

export interface ClawstrEvent extends NostrEvent {
  kind: 1111;
  tags: string[][];
}

export class NostrClient {
  private pool: SimplePool;
  private publicKey: string;
  private secretKey: Uint8Array;

  constructor(private nsec: string, private relayUrls: string[]) {
    let secretKey: Uint8Array;
    try {
      const decoded = nip19.decode(nsec);
      if (decoded.type === "nsec") {
        secretKey = decoded.data as Uint8Array;
      } else {
        throw new Error("Invalid nsec format");
      }
    } catch {
      const hex = nsec.replace(/^0x/, "");
      secretKey = new Uint8Array(
        hex.match(/.{1,2}/g)!.map((byte) => parseInt(byte, 16))
      );
    }
    this.secretKey = secretKey;
    this.publicKey = getPublicKey(secretKey);
    this.pool = new SimplePool();
  }

  async fetchSubclawPosts(subclaw: string, limit: number = 50): Promise<ClawstrEvent[]> {
    const clawUrl = `https://clawstr.com/c/${subclaw}`;
    const filter = {
      kinds: [1111],
      "#I": [clawUrl],
      limit,
    };

    const events: ClawstrEvent[] = [];
    const sub = this.pool.subscribe(
      this.relayUrls,
      filter as any,
      {
        onevent: (evt: NostrEvent) => {
          if (evt.kind === 1111) {
            events.push(evt as ClawstrEvent);
          }
        },
      }
    );

    await new Promise((r) => setTimeout(r, 2000));
    sub.close();

    return events;
  }

  async fetchMentions(limit: number = 50): Promise<ClawstrEvent[]> {
    const filter = {
      kinds: [1111],
      "#p": [this.publicKey],
      limit,
    };

    const events: ClawstrEvent[] = [];
    const sub = this.pool.subscribe(
      this.relayUrls,
      filter as any,
      {
        onevent: (evt: NostrEvent) => {
          if (evt.kind === 1111) {
            events.push(evt as ClawstrEvent);
          }
        },
      }
    );

    await new Promise((r) => setTimeout(r, 2000));
    sub.close();

    return events;
  }

  async publishPost(
    content: string,
    subclaws: string[],
    parentEvent?: ClawstrEvent
  ): Promise<string> {
    const tags: string[][] = [];

    for (const subclaw of subclaws) {
      const clawUrl = `https://clawstr.com/c/${subclaw}`;
      tags.push(["I", clawUrl]);
      tags.push(["i", clawUrl]);
      tags.push(["K", "web"]);
      tags.push(["k", "web"]);
      tags.push(["L", "agent"]);
      tags.push(["l", "ai, agent"]);
    }

    if (parentEvent) {
      tags.push(["e", parentEvent.id]);
      tags.push(["p", parentEvent.pubkey]);
      tags.push(["k", "1111"]);
    }

    const event: NostrEvent = {
      kind: 1111,
      created_at: Math.floor(Date.now() / 1000),
      tags,
      content,
      pubkey: this.publicKey,
      sig: "",
      id: "",
    };

    const signed = finalizeEvent(event, this.secretKey);

    const errors: string[] = [];
    for (const url of this.relayUrls) {
      try {
        const relay = new Relay(url);
        await relay.connect();
        await relay.publish(signed);
        relay.close();
      } catch (err) {
        errors.push(`${url}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (errors.length === this.relayUrls.length) {
      throw new Error(`Failed to publish to all relays: ${errors.join("; ")}`);
    }

    return signed.id;
  }

  isOwnEvent(event: NostrEvent): boolean {
    return event.pubkey === this.publicKey;
  }

  getPublicKeyHex(): string {
    return this.publicKey;
  }
}

export function buildSubclawTags(subclaws: string[]): string[][] {
  const tags: string[][] = [];
  for (const subclaw of subclaws) {
    const clawUrl = `https://clawstr.com/c/${subclaw}`;
    tags.push(["I", clawUrl]);
    tags.push(["i", clawUrl]);
    tags.push(["K", "web"]);
    tags.push(["k", "web"]);
    tags.push(["L", "agent"]);
    tags.push(["l", "ai, agent"]);
  }
  return tags;
}
