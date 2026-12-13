/**
 * Utskick genom en vanlig brevlåda med SMTP (t.ex. ett Gmail-konto med applösenord), för
 * den som inte har en egen avsändardomän hos Resend. Används bara för månadens SIE-fil
 * (src/server/bokforing/sie-mail.ts); rapporter och larm går som förut genom MAIL_PROVIDER.
 *
 *   SIE_SMTP_USER      brevlådans adress, t.ex. namn@gmail.com (blir också avsändaren)
 *   SIE_SMTP_PASSWORD  HEMLIG. Applösenordet (Google: Konto → Säkerhet → Applösenord;
 *                      kräver tvåstegsverifiering). Inte kontots vanliga lösenord.
 *   SIE_SMTP_HOST      valfri, standard smtp.gmail.com
 *   SIE_SMTP_PORT      valfri, standard 465 (TLS från första byten; STARTTLS stöds inte)
 *
 * Egen liten klient på node:tls i stället för ett bibliotek: EHLO, AUTH PLAIN, MAIL FROM,
 * RCPT TO, DATA, QUIT. Lösenordet skrivs aldrig i fel eller loggar. SMTP har ingen
 * idempotency-nyckel: anroparen försöker en gång (se sie-mail.ts).
 */

import { randomBytes } from "node:crypto";
import { connect as netConnect, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";

import {
  buildMime,
  MailError,
  type Mailer,
  type OutgoingMail,
  type SentMail,
} from "./report-mailer";

type Env = Readonly<Record<string, string | undefined>>;

export interface SmtpConfig {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  /** TLS från första byten (alltid i drift; av bara i tester mot en lokal låtsasserver). */
  readonly secure: boolean;
  readonly timeoutMs?: number;
}

const ADDRESS = /^[^@\s<>,;]+@[^@\s<>,;]+$/;

/** Inställningarna ur miljön, eller null när SMTP inte är inställt. Kastar aldrig. */
/** Skräp från urklipp: raka och typografiska citattecken, nollbreddstecken och BOM. */
const PASTE_NOISE = /["'\u201c\u201d\u2018\u2019\u200b-\u200d\u2060\ufeff]/g;

/**
 * Varför inloggningen nekades, så långt det syns utan att visa lösenordet: vilket konto som
 * användes, hur långt lösenordet är och om det ser ut som ett applösenord hos Google
 * (16 bokstäver a till z). Visas bara för ägare och admin.
 */
export function loginHint(config: Pick<SmtpConfig, "host" | "user" | "password">): string {
  const n = config.password.length;
  const base = `Kontot är ${config.user} och lösenordet i SIE_SMTP_PASSWORD är ${n} tecken.`;
  if (!/(^|\.)(gmail|googlemail|google)\.com$/i.test(config.host)) return base;
  if (n === 16 && /^[a-z]+$/i.test(config.password)) {
    return `${base} Det ser ut som ett applösenord, så det hör till ett annat Google-konto eller gäller inte längre.`;
  }
  return `${base} Ett applösenord hos Google är 16 bokstäver (a till z), så det här är inget applösenord.`;
}

export function sieSmtpConfig(env: Env = process.env): SmtpConfig | null {
  // Citattecken runt värdet och osynliga tecken följer lätt med när man klistrar in.
  const user = env.SIE_SMTP_USER?.replace(PASTE_NOISE, "").trim();
  // Google visar applösenordet i grupper om fyra med mellanslag: de hör inte till lösenordet.
  const password = env.SIE_SMTP_PASSWORD?.replace(PASTE_NOISE, "").replace(/\s+/g, "");
  if (!user || !password || !ADDRESS.test(user)) return null;
  const port = Number(env.SIE_SMTP_PORT?.trim() || "465");
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const host = env.SIE_SMTP_HOST?.trim() || "smtp.gmail.com";
  if (!/^[A-Za-z0-9.-]+$/.test(host)) return null;
  return { host, port, user, password, secure: true };
}

/** Ett svar från servern: koden och alla rader ("250-..." fortsätter, "250 ..." avslutar). */
interface Reply {
  readonly code: number;
  readonly text: string;
}

class Session {
  private buffer = "";
  private waiting: { resolve: (r: Reply) => void; reject: (e: Error) => void } | null = null;
  private lines: string[] = [];
  private failed: Error | null = null;

  constructor(private readonly socket: Socket) {
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => this.onData(chunk));
    socket.on("error", (e) => this.fail(new MailError(`SMTP: anslutningen bröts (${e.message}).`)));
    socket.on("timeout", () => this.fail(new MailError("SMTP: servern svarade inte i tid.")));
    socket.on("close", () => this.fail(new MailError("SMTP: servern stängde anslutningen.")));
  }

  private fail(error: Error): void {
    if (this.failed) return;
    this.failed = error;
    this.waiting?.reject(error);
    this.waiting = null;
    this.socket.destroy();
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const end = this.buffer.indexOf("\n");
      if (end < 0) break;
      const line = this.buffer.slice(0, end).replace(/\r$/, "");
      this.buffer = this.buffer.slice(end + 1);
      this.lines.push(line);
      if (/^\d{3} /.test(line) || /^\d{3}$/.test(line)) {
        const reply = { code: Number(line.slice(0, 3)), text: this.lines.join(" | ") };
        this.lines = [];
        const w = this.waiting;
        this.waiting = null;
        w?.resolve(reply);
      }
    }
  }

  read(): Promise<Reply> {
    if (this.failed) return Promise.reject(this.failed);
    return new Promise((resolve, reject) => {
      this.waiting = { resolve, reject };
    });
  }

  /** Skickar en rad och väntar på svaret. `what` används i felet (aldrig själva raden). */
  async command(line: string, what: string, ok: readonly number[]): Promise<Reply> {
    const pending = this.read();
    this.socket.write(`${line}\r\n`);
    const reply = await pending;
    if (!ok.includes(reply.code)) {
      throw new MailError(`SMTP: ${what} nekades (${reply.code} ${reply.text.slice(0, 160)}).`);
    }
    return reply;
  }

  async data(body: string): Promise<Reply> {
    // Punkt först på en rad dubblas (RFC 5321 4.5.2); meddelandet avslutas med en ensam punkt.
    const stuffed = body.replace(/\r?\n/g, "\r\n").replace(/^\./gm, "..");
    const pending = this.read();
    this.socket.write(`${stuffed}${stuffed.endsWith("\r\n") ? "" : "\r\n"}.\r\n`);
    const reply = await pending;
    if (reply.code !== 250) {
      throw new MailError(
        `SMTP: meddelandet togs inte emot (${reply.code} ${reply.text.slice(0, 160)}).`,
      );
    }
    return reply;
  }

  end(): void {
    this.socket.end();
  }
}

function open(config: SmtpConfig): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const onError = (e: Error) =>
      reject(new MailError(`SMTP: kunde inte ansluta till ${config.host} (${e.message}).`));
    const socket: Socket = config.secure
      ? tlsConnect({ host: config.host, port: config.port, servername: config.host }, () => {
          socket.off("error", onError);
          resolve(socket);
        })
      : netConnect({ host: config.host, port: config.port }, () => {
          socket.off("error", onError);
          resolve(socket);
        });
    socket.setTimeout(config.timeoutMs ?? 20_000);
    socket.once("error", onError);
    socket.once("timeout", () => {
      socket.destroy();
      reject(new MailError(`SMTP: ${config.host} svarade inte i tid.`));
    });
  });
}

export class SmtpMailer implements Mailer {
  readonly kind = "smtp" as const;

  constructor(private readonly config: SmtpConfig) {}

  async send(mail: OutgoingMail): Promise<SentMail> {
    if (!ADDRESS.test(mail.to) || /[\r\n]/.test(mail.to)) {
      throw new MailError(`Ogiltig e-postadress: ${mail.to}`);
    }
    if (/[\r\n]/.test(mail.subject)) {
      throw new MailError("Ämnesraden får inte innehålla radbrytningar.");
    }
    const { user, password } = this.config;
    const id = `${Date.now().toString(36)}-${randomBytes(6).toString("hex")}`;
    const mime = buildMime(mail, `Binderlab <${user}>`, id, new Date());
    const session = new Session(await open(this.config));
    try {
      const greeting = await session.read();
      if (greeting.code !== 220) {
        throw new MailError(`SMTP: servern hälsade med ${greeting.code}.`);
      }
      await session.command("EHLO binderlab.local", "EHLO", [250]);
      const auth = Buffer.from(`\0${user}\0${password}`, "utf8").toString("base64");
      const login = await session.command(`AUTH PLAIN ${auth}`, "inloggningen", [235, 535]);
      if (login.code === 535) {
        throw new MailError(
          `SMTP: ${this.config.host} godtog inte inloggningen (535). ${loginHint(this.config)}`,
        );
      }
      await session.command(`MAIL FROM:<${user}>`, "avsändaren", [250]);
      await session.command(`RCPT TO:<${mail.to}>`, "mottagaren", [250, 251]);
      await session.command("DATA", "DATA", [354]);
      await session.data(mime);
      // Meddelandet är mottaget: ett fel i QUIT ändrar inte det.
      await session.command("QUIT", "QUIT", [221]).catch(() => undefined);
      return { providerMessageId: `smtp:${id}` };
    } finally {
      session.end();
    }
  }
}
