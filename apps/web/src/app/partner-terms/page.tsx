'use client';
/**
 * Partner Terms — the contract between StyleNow and a salon.
 *
 * Like the customer terms, this page only states what the software really
 * does, and takes the numbers from the engine. Change a money rule and this
 * text (and PARTNER_TERMS_VERSION) has to change with it. German prevails.
 */
import Link from 'next/link';
import { useI18n } from '@/lib/i18n';
import { InfoPage } from '@/components/InfoPage';
import { money } from '@/lib/format';
import { PARTNER_TERMS_VERSION } from '@/lib/legal';
import { CARD_FEE_FIXED_CENTS, CARD_FEE_PCT, COMMISSION_NOTICE_DAYS, FEE_SALON_SHARE_PCT, PRIME_PLATFORM_SHARE_PCT } from '@/core/store';

const C = {
  en: {
    title: 'Partner Terms for salons',
    lead: 'What StyleNow does for your business, what it costs, and when you get your money. The German version is the binding one.',
    draft: 'Draft: a lawyer has not checked these terms yet, and the operator’s details in the imprint are still placeholders. They must be completed before real salons sign up.',
    version: 'Version',
    dpa: 'Data processing agreement (AVV)',
    s: (m: (c: number) => string) => [
      ['1. Who these terms are for', 'These terms apply between the operator of StyleNow (see imprint) and businesses that offer appointments on StyleNow ("salon"). They are for businesses only, not for consumers.'],
      ['2. What StyleNow does', 'StyleNow provides the booking page, calendar, customer list and online payment, and brings customers to the salon. The contract for the treatment is between the salon and the customer. StyleNow does not provide the treatment.'],
      ['3. StyleNow is free for salons', 'At the moment StyleNow charges salons nothing: no monthly fee and no commission. Only three things reduce a payout: the card fee for online payments (section 8), the shared Prime surcharge (section 7) and the shared no-show fees (section 10). StyleNow may charge customers it brought a booking fee of its own. The customer pays it to StyleNow; it does not change the salon’s price or payout.'],
      ['4. If this changes', `StyleNow may introduce a commission or a fee later. It tells every salon by email at least ${COMMISSION_NOTICE_DAYS} days before (section 17), and a salon that does not agree can leave before then. Bookings already made when the change is announced stay free. For every business a salon has brought to StyleNow, it gets one more month free of commission; the new business gets one extra month too.`],
      ['5. Your own customers are free', 'Even if a commission is introduced later, none is charged for bookings through the salon’s own link, QR code or website button, for bookings the salon enters itself, and for customers whose first booking at the salon came that way or whom the salon imported before StyleNow brought them. Customers are recognised by device, phone number or email address.'],
      ['6. No going around', 'If a commission applies to a booking StyleNow brought, and the salon cancels it and enters the same customer again within 14 days, the commission stays due.'],
      ['7. Prime appointments', `The surcharge for a Prime flexible appointment is shared: ${100 - PRIME_PLATFORM_SHARE_PCT} % for the salon, ${PRIME_PLATFORM_SHARE_PCT} % for StyleNow. Discounts StyleNow gives its customers on the surcharge come out of StyleNow’s share.`],
      ['8. Online payment and payout', `Online payments are processed by Stripe. To be paid out, the salon needs a connected Stripe account and must accept Stripe’s terms. StyleNow pays out the salon’s share once the salon has marked the visit as completed. The card fee (${CARD_FEE_PCT} % plus ${m(CARD_FEE_FIXED_CENTS)}) is passed on at cost; each side pays it on its own share. If a customer cancels in time, the money goes back to the customer.`],
      ['9. Payment at the salon and your till', 'If a customer pays at the salon, the salon collects the money itself and records it in its own till. StyleNow is not a till and does not replace one. The salon is responsible for its till, receipts and taxes. StyleNow’s share of a Prime surcharge on such a visit, and any commission that applies, is deducted from the next payout.'],
      ['10. Cancellations and no-shows', `The salon sets its own rules for free cancellation, late cancellation and no-shows. The customer sees them before booking, and they are fixed on the booking. The salon must set only fees the law allows. Fees that customers actually pay online for a late cancellation or a no-show are shared: ${FEE_SALON_SHARE_PCT} % for the salon, ${100 - FEE_SALON_SHARE_PCT} % for StyleNow. Each side pays the card fee on its own share. StyleNow pays out the salon’s share after the fee has been collected. If the salon gives the fee back to the customer, its share is taken back or deducted from the next payout. If the salon cancels, the customer gets everything back.`],
      ['11. Gift cards', 'For a gift card bought online, the salon receives the money for the part a customer actually uses. A balance not used within one year of purchase counts as income of StyleNow. The card stays usable; if it is used later, StyleNow still pays the salon.'],
      ['12. What the salon must do', 'The salon keeps prices, services, opening hours and free times correct, honours confirmed bookings, marks visits truthfully as completed or missed, and has the permits, qualifications and insurance its work needs. It may only upload photos and texts it has the rights to. Logins must not be shared.'],
      ['13. Order of search results', 'The standard order depends on: distance, rating and number of reviews, price and budget, how soon a time is free, language, reliability and, if the customer allowed it, personal taste. New salons get a small boost, and one chain cannot fill the top of the list. Salons cannot pay for a better position. Customers can also sort by distance, price or rating.'],
      ['14. Reviews', 'Only customers with a completed visit can write a review. The salon may answer publicly. It must not buy or invent reviews.'],
      ['15. Data', 'The salon is responsible for the data of its customers. StyleNow processes it for the salon under the data processing agreement. The salon can see and export its bookings and its settings in the dashboard. StyleNow uses data from its own customer accounts under its privacy policy.'],
      ['16. Start, end and suspension', 'The contract starts when the salon is activated and has no minimum term. The salon can leave at any time by disconnecting its business in the dashboard; confirmed appointments must still be honoured or cancelled. StyleNow can end the contract with 30 days’ notice, giving reasons. StyleNow may take a salon off search and booking at once for serious reasons, such as fraud, danger to customers or serious breaches of these terms, and tells the salon the reason. Payouts already earned are still paid.'],
      ['17. Changes', 'StyleNow announces changes to these terms by email at least 30 days before they apply. A salon that does not agree can leave before then. Bookings already made keep the commission rate they were made with.'],
      ['18. Liability', 'StyleNow is fully liable for intent and gross negligence, for injury to life, body or health, and where the law requires it. For slight negligence StyleNow is liable only if it breaches an essential duty, and then only for the typical damage that could be foreseen. The salon is liable for its treatments.'],
      ['19. Complaints and law', 'Complaints can be sent to the contact in the imprint. German law applies. If one clause is invalid, the others stay valid.'],
    ],
  },
  de: {
    title: 'Partner-AGB für Salons',
    lead: 'Was StyleNow für deinen Betrieb tut, was es kostet und wann du dein Geld bekommst. Verbindlich ist die deutsche Fassung.',
    draft: 'Entwurf: Diese Bedingungen sind noch nicht anwaltlich geprüft, und die Angaben zum Betreiber im Impressum sind noch Platzhalter. Beides muss vor der Anmeldung echter Salons erledigt sein.',
    version: 'Fassung',
    dpa: 'Auftragsverarbeitungsvertrag (AVV)',
    s: (m: (c: number) => string) => [
      ['1. Geltung', 'Diese Bedingungen gelten zwischen dem Betreiber von StyleNow (siehe Impressum) und Betrieben, die über StyleNow Termine anbieten („Salon“). Sie richten sich nur an Unternehmer (§ 14 BGB), nicht an Verbraucher.'],
      ['2. Leistung von StyleNow', 'StyleNow stellt Buchungsseite, Kalender, Kundenliste und Online-Zahlung bereit und vermittelt Kundschaft. Der Vertrag über die Behandlung kommt zwischen Salon und Kunde zustande. StyleNow erbringt die Behandlung nicht.'],
      ['3. Für Salons kostenlos', 'Derzeit berechnet StyleNow den Salons nichts: keine monatliche Grundgebühr und keine Provision. Nur drei Dinge mindern eine Auszahlung: die Kartengebühr bei Online-Zahlung (Ziffer 8), der geteilte Prime-Aufschlag (Ziffer 7) und die geteilten Ausfallgebühren (Ziffer 10). StyleNow kann von Kunden, die es gebracht hat, eine eigene Buchungsgebühr verlangen. Der Kunde zahlt sie an StyleNow; Preis und Auszahlung des Salons ändern sich dadurch nicht.'],
      ['4. Wenn sich das ändert', `StyleNow kann später eine Provision oder Gebühr einführen. StyleNow kündigt das jedem Salon mindestens ${COMMISSION_NOTICE_DAYS} Tage vorher per E-Mail an (Ziffer 17); wer nicht einverstanden ist, kann bis dahin gehen. Buchungen, die bei der Ankündigung schon bestehen, bleiben kostenlos. Für jeden Betrieb, den ein Salon zu StyleNow gebracht hat, erhält er einen weiteren provisionsfreien Monat; der neue Betrieb erhält ebenfalls einen zusätzlichen Monat.`],
      ['5. Eigene Kundschaft bleibt frei', 'Auch wenn später eine Provision eingeführt wird, bleiben provisionsfrei: Buchungen über den eigenen Link, QR-Code oder Website-Button des Salons, vom Salon selbst eingetragene Buchungen sowie Kunden, deren erste Buchung im Salon auf diesem Weg kam oder die der Salon importiert hat, bevor StyleNow sie gebracht hat. Kunden werden über Gerät, Telefonnummer oder E-Mail-Adresse wiedererkannt.'],
      ['6. Keine Umgehung', 'Gilt für eine von StyleNow gebrachte Buchung eine Provision und storniert der Salon sie und trägt denselben Kunden innerhalb von 14 Tagen erneut ein, bleibt die Provision geschuldet.'],
      ['7. Prime-Termine', `Der Aufschlag für einen Prime-Flextermin wird geteilt: ${100 - PRIME_PLATFORM_SHARE_PCT} % für den Salon, ${PRIME_PLATFORM_SHARE_PCT} % für StyleNow. Rabatte, die StyleNow seinen Kunden auf den Aufschlag gibt, gehen vom Anteil von StyleNow ab.`],
      ['8. Online-Zahlung und Auszahlung', `Online-Zahlungen werden über Stripe abgewickelt. Für Auszahlungen braucht der Salon ein verbundenes Stripe-Konto und muss die Bedingungen von Stripe akzeptieren. StyleNow zahlt den Anteil des Salons aus, sobald der Salon den Besuch als abgeschlossen markiert hat. Die Kartengebühr (${String(CARD_FEE_PCT).replace('.', ',')} % plus ${m(CARD_FEE_FIXED_CENTS)}) wird ohne Aufschlag weitergegeben; jede Seite trägt sie für ihren Anteil. Storniert ein Kunde rechtzeitig, erhält er sein Geld zurück.`],
      ['9. Zahlung im Salon und eigene Kasse', 'Zahlt ein Kunde im Salon, nimmt der Salon das Geld selbst ein und erfasst es in seiner eigenen Kasse. StyleNow ist keine Kasse und ersetzt keine. Für Kasse, Belege und Steuern ist der Salon verantwortlich. Der Anteil von StyleNow an einem Prime-Aufschlag für einen solchen Besuch und eine etwaige Provision werden mit der nächsten Auszahlung verrechnet.'],
      ['10. Absagen und Nichterscheinen', `Der Salon legt seine Regeln für kostenlose Absage, späte Absage und Nichterscheinen selbst fest. Der Kunde sieht sie vor der Buchung, und sie werden in der Buchung festgeschrieben. Der Salon darf nur rechtlich zulässige Gebühren festlegen. Gebühren, die Kunden für eine späte Absage oder Nichterscheinen tatsächlich online zahlen, werden geteilt: ${FEE_SALON_SHARE_PCT} % für den Salon, ${100 - FEE_SALON_SHARE_PCT} % für StyleNow. Jede Seite trägt die Kartengebühr für ihren Anteil. StyleNow zahlt den Anteil des Salons aus, nachdem die Gebühr eingezogen wurde. Erstattet der Salon dem Kunden die Gebühr, wird sein Anteil zurückgeholt oder mit der nächsten Auszahlung verrechnet. Sagt der Salon ab, bekommt der Kunde alles zurück.`],
      ['11. Gutscheine', 'Bei online gekauften Gutscheinen erhält der Salon das Geld für den Teil, den ein Kunde tatsächlich einlöst. Ein Guthaben, das ein Jahr nach dem Kauf nicht genutzt ist, gilt als Einnahme von StyleNow. Der Gutschein bleibt einlösbar; wird er später genutzt, zahlt StyleNow den Salon trotzdem aus.'],
      ['12. Pflichten des Salons', 'Der Salon hält Preise, Leistungen, Öffnungszeiten und freie Zeiten richtig, erfüllt bestätigte Buchungen, markiert Besuche wahrheitsgemäß als abgeschlossen oder nicht erschienen und verfügt über die nötigen Genehmigungen, Qualifikationen und Versicherungen. Er lädt nur Fotos und Texte hoch, an denen er die Rechte hat. Zugänge dürfen nicht geteilt werden.'],
      ['13. Reihenfolge der Suchergebnisse', 'Die Standardreihenfolge richtet sich nach: Entfernung, Bewertung und Zahl der Bewertungen, Preis und Budget, nächstem freien Termin, Sprache, Zuverlässigkeit und, wenn der Kunde zugestimmt hat, persönlicher Geschmack. Neue Salons erhalten einen kleinen Vorteil, und eine Kette kann nicht alle vorderen Plätze belegen. Eine bessere Position kann nicht gekauft werden. Kunden können auch nach Entfernung, Preis oder Bewertung sortieren.'],
      ['14. Bewertungen', 'Nur Kunden mit abgeschlossenem Besuch können bewerten. Der Salon darf öffentlich antworten. Er darf Bewertungen weder kaufen noch erfinden.'],
      ['15. Daten', 'Für die Daten seiner Kunden ist der Salon verantwortlich. StyleNow verarbeitet sie für den Salon nach dem Auftragsverarbeitungsvertrag. Seine Buchungen und Einstellungen kann der Salon im Dashboard einsehen und exportieren. Daten aus eigenen Kundenkonten nutzt StyleNow nach seiner Datenschutzerklärung.'],
      ['16. Beginn, Ende und Sperrung', 'Der Vertrag beginnt mit der Freischaltung und hat keine Mindestlaufzeit. Der Salon kann jederzeit gehen, indem er seinen Betrieb im Dashboard trennt; bestätigte Termine muss er noch erfüllen oder absagen. StyleNow kann mit einer Frist von 30 Tagen unter Angabe von Gründen kündigen. Aus wichtigem Grund, etwa bei Betrug, Gefahr für Kunden oder schweren Verstößen gegen diese Bedingungen, kann StyleNow einen Salon sofort aus Suche und Buchung nehmen und teilt ihm den Grund mit. Bereits verdiente Auszahlungen werden geleistet.'],
      ['17. Änderungen', 'StyleNow kündigt Änderungen dieser Bedingungen mindestens 30 Tage vorher per E-Mail an. Wer nicht einverstanden ist, kann bis dahin gehen. Bereits gemachte Buchungen behalten ihren Provisionssatz.'],
      ['18. Haftung', 'StyleNow haftet unbeschränkt bei Vorsatz und grober Fahrlässigkeit, bei Verletzung von Leben, Körper oder Gesundheit und soweit das Gesetz es zwingend vorsieht. Bei leichter Fahrlässigkeit haftet StyleNow nur für die Verletzung wesentlicher Vertragspflichten und begrenzt auf den vorhersehbaren, vertragstypischen Schaden. Für seine Behandlungen haftet der Salon.'],
      ['19. Beschwerden und Recht', 'Beschwerden gehen an den Kontakt im Impressum. Es gilt deutsches Recht. Ist eine Klausel unwirksam, bleiben die übrigen wirksam.'],
    ],
  },
};

export default function PartnerTermsPage() {
  const { lang } = useI18n();
  const c = C[lang];
  return (
    <InfoPage
      title={c.title}
      lead={c.lead}
      aside={<div className="alert" style={{ marginBottom: 20 }}>⚠️ {c.draft}</div>}
      sections={[
        ...c.s((cents) => money(cents, lang)).map(([h, p]) => ({ heading: h, body: <p>{p}</p> })),
        { body: <p><Link href="/dpa">{c.dpa}</Link> · {c.version} {PARTNER_TERMS_VERSION}</p> },
      ]}
    />
  );
}
