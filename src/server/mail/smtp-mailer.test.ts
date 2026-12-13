/**
 * SMTP-klienten mot en låtsasserver på den egna datorn (utan TLS): rätt kommandon i rätt
 * ordning, bilagan kommer fram, punkt först på en rad dubblas, fel inloggning ger ett fel
 * utan lösenordet, och miljövariablerna tolkas.
 */

import { createServer, type Server, type Socket } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { loginHint, sieSmtpConfig, SmtpMailer } from "./smtp-mailer";

interface Fake {
  server: Server;
  port: number;
  commands: string[];
  message: string;
}

function fakeSmtp(opts: { rejectAuth?: boolean } = {}): Promise<Fake> {
  const fake: Fake = { server: null as never, port: 0, commands: [], message: "" };
  fake.server = createServer((socket: Socket) => {
    socket.setEncoding("utf8");
    let inData = false;
    let buffer = "";
    socket.write("220 fake ESMTP\r\n");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      for (;;) {
        if (inData) {
          const end = buffer.indexOf("\r\n.\r\n");
          if (end < 0) return;
          fake.message = buffer.slice(0, end);
          buffer = buffer.slice(end + 5);
          inData = false;
          socket.write("250 OK queued\r\n");
          continue;
        }
        const nl = buffer.indexOf("\r\n");
        if (nl < 0) return;
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 2);
        fake.commands.push(line.replace(/^AUTH PLAIN .*/, "AUTH PLAIN <dolt>"));
        if (line.startsWith("EHLO")) socket.write("250-fake\r\n250-AUTH PLAIN LOGIN\r\n250 OK\r\n");
        else if (line.startsWith("AUTH")) {
          const [, user, pass] = Buffer.from(line.slice(11), "base64").toString("utf8").split("\0");
          const ok =
            !opts.rejectAuth && user === "avsandare@example.test" && pass === "abcdefghijklmnop";
          socket.write(
            ok ? "235 Accepted\r\n" : "535 5.7.8 Username and Password not accepted\r\n",
          );
        } else if (line.startsWith("MAIL FROM") || line.startsWith("RCPT TO"))
          socket.write("250 OK\r\n");
        else if (line === "DATA") {
          inData = true;
          socket.write("354 Go ahead\r\n");
        } else if (line === "QUIT") {
          socket.write("221 Bye\r\n");
          socket.end();
        } else socket.write("502 Unknown\r\n");
      }
    });
  });
  return new Promise((resolve) => {
    fake.server.listen(0, "127.0.0.1", () => {
      fake.port = (fake.server.address() as { port: number }).port;
      resolve(fake);
    });
  });
}

let fake: Fake | null = null;
afterEach(() => {
  fake?.server.close();
  fake = null;
});

const config = (port: number, password = "abcdefghijklmnop") => ({
  host: "127.0.0.1",
  port,
  user: "avsandare@example.test",
  password,
  secure: false,
  timeoutMs: 3000,
});

describe("SmtpMailer", () => {
  it("loggar in, skickar meddelandet med bilagan och avslutar", async () => {
    fake = await fakeSmtp();
    const sent = await new SmtpMailer(config(fake.port)).send({
      to: "bolaget.sie@inbox.example.test",
      subject: "SIE Bolaget 2026-10",
      text: "Rad ett\r\n.punkt först på raden\r\n",
      html: "<p>Rad</p>",
      attachments: [
        {
          filename: "verifikation-2026-10.si",
          contentType: "application/octet-stream",
          content: new TextEncoder().encode("#SIETYP 4\r\n"),
        },
      ],
    });
    expect(sent.providerMessageId).toMatch(/^smtp:/);
    expect(fake.commands).toEqual([
      "EHLO binderlab.local",
      "AUTH PLAIN <dolt>",
      "MAIL FROM:<avsandare@example.test>",
      "RCPT TO:<bolaget.sie@inbox.example.test>",
      "DATA",
      "QUIT",
    ]);
    expect(fake.message).toContain("From: Binderlab <avsandare@example.test>");
    expect(fake.message).toContain("To: bolaget.sie@inbox.example.test");
    expect(fake.message).toContain('filename="verifikation-2026-10.si"');
    expect(fake.message).toContain(Buffer.from("#SIETYP 4\r\n").toString("base64"));
    // Ingen rad i det som skickades är en ensam punkt (då hade meddelandet kapats).
    expect(fake.message.split("\r\n")).not.toContain(".");
  });

  it("fel lösenord ger ett fel som inte innehåller lösenordet", async () => {
    fake = await fakeSmtp({ rejectAuth: true });
    const error = await new SmtpMailer(config(fake.port, "hemligt-losenord"))
      .send({ to: "a@example.test", subject: "x", text: "x", html: "x" })
      .then(
        () => null,
        (e: Error) => e,
      );
    expect(error?.message).toContain("godtog inte inloggningen (535)");
    expect(error?.message).toContain("är 16 tecken");
    expect(error?.message).not.toContain("hemligt-losenord");
    expect(error?.message).not.toContain(Buffer.from("hemligt-losenord").toString("base64"));
    expect(fake.commands).not.toContain("DATA");
  });

  it("en ogiltig mottagare stoppas före anslutningen", async () => {
    const error = await new SmtpMailer(config(9))
      .send({
        to: "a@example.test>\r\nRCPT TO:<b@example.test",
        subject: "x",
        text: "x",
        html: "x",
      })
      .then(
        () => null,
        (e: Error) => e,
      );
    expect(error?.message).toContain("Ogiltig e-postadress");
  });
});

describe("sieSmtpConfig", () => {
  it("är av utan användare eller lösenord", () => {
    expect(sieSmtpConfig({})).toBeNull();
    expect(sieSmtpConfig({ SIE_SMTP_USER: "a@gmail.com" })).toBeNull();
    expect(sieSmtpConfig({ SIE_SMTP_USER: "inte en adress", SIE_SMTP_PASSWORD: "x" })).toBeNull();
  });

  it("Gmail som standard, och mellanslagen i applösenordet tas bort", () => {
    expect(
      sieSmtpConfig({ SIE_SMTP_USER: " a@gmail.com ", SIE_SMTP_PASSWORD: "abcd efgh ijkl mnop" }),
    ).toEqual({
      host: "smtp.gmail.com",
      port: 465,
      user: "a@gmail.com",
      password: "abcdefghijklmnop",
      secure: true,
    });
  });

  it("citattecken och osynliga tecken från urklipp tas bort", () => {
    expect(
      sieSmtpConfig({
        SIE_SMTP_USER: '"a@gmail.com"',
        SIE_SMTP_PASSWORD: "\u201cabcd efgh\u200b ijkl mnop\u201d\n",
      }),
    ).toMatchObject({ user: "a@gmail.com", password: "abcdefghijklmnop" });
  });
});

describe("loginHint", () => {
  const gmail = { host: "smtp.gmail.com", user: "a@gmail.com" };

  it("säger när lösenordet inte är ett applösenord, utan att visa det", () => {
    const hint = loginHint({ ...gmail, password: "MittVanliga1!" });
    expect(hint).toContain("a@gmail.com");
    expect(hint).toContain("13 tecken");
    expect(hint).toContain("inget applösenord");
    expect(hint).not.toContain("MittVanliga1!");
  });

  it("säger när det ser ut som ett applösenord", () => {
    const hint = loginHint({ ...gmail, password: "abcdefghijklmnop" });
    expect(hint).toContain("16 tecken");
    expect(hint).toContain("annat Google-konto");
    expect(hint).not.toContain("abcdefghijklmnop");
  });
});
