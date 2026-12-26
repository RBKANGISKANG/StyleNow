'use client';
/**
 * Auftragsverarbeitungsvertrag (AVV, Art. 28 GDPR) between a salon and StyleNow.
 * The measures and service providers listed are the ones this software uses;
 * a new provider that sees customer data has to be added here.
 */
import Link from 'next/link';
import { useI18n } from '@/lib/i18n';
import { InfoPage } from '@/components/InfoPage';
import { PARTNER_TERMS_VERSION } from '@/lib/legal';

const C = {
  en: {
    title: 'Data processing agreement (AVV)',
    lead: 'How StyleNow handles your customers’ data on your behalf (Art. 28 GDPR). The German version is the binding one.',
    draft: 'Draft: not checked by a lawyer yet. Hosting provider, server location and the contracts with the service providers below must be completed before real customer data is stored.',
    back: 'Partner Terms',
    version: 'Version',
    s: [
      ['1. Subject and duration', 'StyleNow (processor) processes personal data for the salon (controller) in order to run bookings, calendar, customer list, messages and reminders. This agreement is part of the Partner Terms and lasts as long as they do.'],
      ['2. Data and people', 'Affected are the salon’s customers and team members. Data: name, phone number, email address, appointments, services, prices, messages, notes, photos, and working times of the team. If the salon enters allergies, patch tests or treatment notes, this can be health data (Art. 9 GDPR); the salon needs a legal basis for it.'],
      ['3. Instructions', 'StyleNow processes the data only to provide the service and on the salon’s documented instructions, including what the salon sets in the dashboard. If StyleNow thinks an instruction breaks the law, it says so.'],
      ['4. Confidentiality', 'Only people who need the data for their work and are bound to confidentiality get access.'],
      ['5. Security', 'Among other things: encrypted transfer (HTTPS), passwords stored only as salted hashes, separate access per salon and team member, database tables closed to public access, card data only at Stripe, and daily backups kept for 14 days.'],
      ['6. Service providers', 'The salon agrees to these providers, where the function is used: the hosting and database provider (to be named), Stripe (payment), Resend (email), Twilio (SMS). StyleNow announces new or replaced providers 30 days in advance; the salon can object. If data leaves the EU, StyleNow makes sure the GDPR’s conditions for this are met.'],
      ['7. Help and data breaches', 'StyleNow helps the salon to answer customer requests (access, correction, deletion, export) and to meet its duties under Art. 32 to 36 GDPR. StyleNow reports a data breach to the salon without undue delay after learning of it.'],
      ['8. Deletion', 'When the contract ends, StyleNow deletes the salon’s customer data or returns it, as the salon chooses, unless the law requires it to be kept. The salon tells StyleNow its choice through the contact in the imprint. Backups expire after 14 days.'],
      ['9. Checks', 'StyleNow gives the salon the information needed to show that these duties are met, and allows checks after reasonable notice.'],
    ],
  },
  de: {
    title: 'Auftragsverarbeitungsvertrag (AVV)',
    lead: 'Wie StyleNow die Daten deiner Kundschaft in deinem Auftrag verarbeitet (Art. 28 DSGVO). Verbindlich ist die deutsche Fassung.',
    draft: 'Entwurf: noch nicht anwaltlich geprüft. Hosting-Anbieter, Serverstandort und die Verträge mit den unten genannten Dienstleistern müssen vor der Speicherung echter Kundendaten ergänzt werden.',
    back: 'Partner-AGB',
    version: 'Fassung',
    s: [
      ['1. Gegenstand und Dauer', 'StyleNow (Auftragsverarbeiter) verarbeitet personenbezogene Daten für den Salon (Verantwortlicher), um Buchungen, Kalender, Kundenliste, Nachrichten und Erinnerungen zu betreiben. Dieser Vertrag ist Teil der Partner-AGB und gilt so lange wie diese.'],
      ['2. Daten und Personen', 'Betroffen sind Kunden und Teammitglieder des Salons. Daten: Name, Telefonnummer, E-Mail-Adresse, Termine, Leistungen, Preise, Nachrichten, Notizen, Fotos sowie Arbeitszeiten des Teams. Trägt der Salon Allergien, Verträglichkeitstests oder Behandlungsnotizen ein, können das Gesundheitsdaten sein (Art. 9 DSGVO); dafür braucht der Salon eine Rechtsgrundlage.'],
      ['3. Weisungen', 'StyleNow verarbeitet die Daten nur zur Erbringung des Dienstes und auf dokumentierte Weisung des Salons; dazu gehört, was der Salon im Dashboard einstellt. Hält StyleNow eine Weisung für rechtswidrig, weist es darauf hin.'],
      ['4. Vertraulichkeit', 'Zugriff haben nur Personen, die die Daten für ihre Arbeit brauchen und zur Vertraulichkeit verpflichtet sind.'],
      ['5. Sicherheit', 'Unter anderem: verschlüsselte Übertragung (HTTPS), Passwörter nur als gesalzene Hashes, getrennte Zugänge je Salon und Teammitglied, für die Öffentlichkeit gesperrte Datenbanktabellen, Kartendaten nur bei Stripe und tägliche Sicherungen, die 14 Tage aufbewahrt werden.'],
      ['6. Dienstleister', 'Der Salon stimmt diesen Dienstleistern zu, soweit die jeweilige Funktion genutzt wird: Hosting- und Datenbankanbieter (noch zu benennen), Stripe (Zahlung), Resend (E-Mail), Twilio (SMS). Neue oder ersetzte Dienstleister kündigt StyleNow 30 Tage vorher an; der Salon kann widersprechen. Verlassen Daten die EU, stellt StyleNow die Voraussetzungen der DSGVO dafür sicher.'],
      ['7. Unterstützung und Datenpannen', 'StyleNow hilft dem Salon, Anfragen von Kunden (Auskunft, Berichtigung, Löschung, Export) zu beantworten und seine Pflichten nach Art. 32 bis 36 DSGVO zu erfüllen. Eine Datenpanne meldet StyleNow dem Salon unverzüglich nach Bekanntwerden.'],
      ['8. Löschung', 'Endet der Vertrag, löscht StyleNow die Kundendaten des Salons oder gibt sie zurück, je nach Wahl des Salons, soweit das Gesetz keine Aufbewahrung verlangt. Seine Wahl teilt der Salon über den Kontakt im Impressum mit. Sicherungen laufen nach 14 Tagen ab.'],
      ['9. Kontrolle', 'StyleNow gibt dem Salon die Informationen, die er zum Nachweis dieser Pflichten braucht, und ermöglicht Prüfungen nach angemessener Ankündigung.'],
    ],
  },
};

export default function DpaPage() {
  const { lang } = useI18n();
  const c = C[lang];
  return (
    <InfoPage
      title={c.title}
      lead={c.lead}
      aside={<div className="alert" style={{ marginBottom: 20 }}>⚠️ {c.draft}</div>}
      sections={[
        ...c.s.map(([h, p]) => ({ heading: h, body: <p>{p}</p> })),
        { body: <p><Link href="/partner-terms">{c.back}</Link> · {c.version} {PARTNER_TERMS_VERSION}</p> },
      ]}
    />
  );
}
