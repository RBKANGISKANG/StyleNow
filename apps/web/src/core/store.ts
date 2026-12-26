/**
 * Demo store — an in-memory stand-in for the real API + Postgres.
 *
 * It reuses the scaffold's pure domain modules verbatim (availability
 * projection, dynamic pricing, matching, cancellation outcomes) and mirrors the
 * booking service's semantics: seat-before-money, 8-minute holds, idempotency
 * keys, and 409-with-alternatives when a slot is taken. What Postgres enforces
 * with EXCLUDE constraints the demo enforces with an overlap check — same
 * contract, weaker guarantee, which is exactly why production keeps Postgres.
 */
import {
  slotsForStaff,
  aggregateSlots,
  overlaps,
  mergeIntervals,
  type Interval,
  type ServiceTiming,
  type StaffDay,
} from '@stylenow/api/domain/availability';
import {
  evaluatePrice,
  cancellationOutcome,
  type PriceContext,
  type PricingRule,
} from '@stylenow/api/domain/pricing';
import { rank, type MatchCandidate, type MatchQuery } from '@stylenow/api/domain/matching';
import {
  aggregate,
  occupancyForBasket,
  HOLD_TTL_SECONDS,
} from '@stylenow/api/modules/booking/booking.service';
import {
  SHOPS,
  STANDARD_RULES,
  USER_LOCATION,
  VOUCHERS,
  LOYALTY_EARN_PER_EURO,
  LOYALTY_POINTS_PER_EURO_REDEEMED,
  type SeedShop,
  type SeedService,
  type Voucher,
} from './seed';
import { atMinute, dayStart, isoDateOf, isoDow, minuteOfDay, addDays, todayIso } from './time';
import { resolveLocation } from './geo';

const MIN = 60_000;

// ---------------------------------------------------------------------------
// state
// ---------------------------------------------------------------------------

export type BookingStatus =
  | 'hold'
  | 'pending_payment'
  | 'confirmed'
  | 'completed'
  | 'no_show'
  | 'cancelled_by_customer'
  | 'cancelled_by_shop';

export type PaymentMethod = 'card' | 'paypal' | 'apple_pay' | 'google_pay' | 'sepa' | 'at_salon';

export const OCCASIONS = ['birthday', 'wedding', 'event', 'interview'] as const;
export type Occasion = (typeof OCCASIONS)[number];

/** Why an appointment was called off — a fixed list, so it can be counted. */
export const CANCEL_REASONS = ['ill', 'work', 'childcare', 'transport', 'found_other', 'price', 'other'] as const;
export type CancelReason = (typeof CANCEL_REASONS)[number];

/**
 * One line of a price quote. `label` is the stored English/German fallback;
 * when `key` is set the UI renders t(key, vars) instead, so machine-made
 * lines (package, membership, birthday) localise at display time.
 */
export interface BreakdownLine {
  label: string;
  cents: number;
  key?: string;
  vars?: Record<string, string | number>;
}

export interface Booking {
  id: string;
  reference: string;
  deviceId: string;
  shopId: string;
  serviceIds: string[];
  staffId: string;
  startsAt: number;
  endsAt: number;
  staffRanges: Interval[];
  status: BookingStatus;
  holdExpiresAt: number | null;
  quote: {
    subtotalCents: number;
    travelFeeCents: number;
    discountCents: number;
    vatCents: number;
    totalCents: number;
    depositCents: number;
    breakdown: BreakdownLine[];
    /** the Prime premium inside totalCents — split 50/50 with the salon */
    primeCents?: number;
    /** the Prime premium before a level discount (the salon's half is taken from this) */
    primeListCents?: number;
  };
  paidCents: number;
  /** The salon's share of the online money, once the visit happened. */
  payout?: SalonPayout;
  /** The customer who invited this guest (device id) — counts once the visit is completed. */
  referredBy?: string;
  /** Where the guest came from: the salon's own link/QR (no commission) or StyleNow's marketplace. */
  source?: 'salon_link' | 'marketplace';
  /**
   * The commission rate agreed when the booking was made (0 for own customers
   * and in the free months). Frozen here so that moving the appointment to
   * another date can never change what the visit costs the business.
   */
  commissionPct?: number;
  /** stamped when the booking was confirmed — tells a real booking from an abandoned checkout */
  confirmedAt?: number;
  cancelledAt?: number;
  /** this booking re-enters a cancelled StyleNow booking (its id) and keeps that booking's commission */
  replaces?: string;
  replacedBy?: string;
  /** the card that guarantees a pay-at-salon visit; forgotten once it is no longer needed */
  cardOnFile?: CardOnFile;
  /** a no-show or late-cancellation fee taken from that card */
  feeCharge?: FeeCharge;
  /** what the customer pays StyleNow for this booking; never part of `quote`, so the salon's numbers do not know it */
  bookingFee?: BookingFee;
  /** the guest ticked "review request and reminders by email" for this business */
  marketingOk?: boolean;
  reviewAskedAt?: number;
  winbackAt?: number;
  /** Set once at completion: what StyleNow earns on this visit and how it is collected. */
  commission?: { shareCents: number; fromOnlineCents: number; owedCents: number };
  /** money actually returned to the customer after a cancellation */
  refundedCents?: number;
  guestName: string;
  /** how the shop reaches this customer — optional, asked at checkout */
  guestPhone?: string;
  /** where confirmations and reminders go (optional) */
  guestEmail?: string;
  /** set once the day-before reminder went out */
  remindedAt?: number;
  /** what the customer wants the shop to know (allergies, parking, …) */
  guestNote?: string;
  policySnapshot: { freeUntilHours: number; lateFeePercent: number; noShowFeePercent: number };
  cancellation?: { feeCents: number; refundCents: number; reason: string };
  review?: { rating: number; text: string; date: string; tags?: ReviewTag[] };
  /** the shop's public answer to that review */
  reviewReply?: { text: string; at: string };
  tipCents?: number;
  pointsSpent?: number;
  voucherCode?: string;
  /** the part of the discount funded by a gift card — deducted from the card
   *  only when the booking confirms, never on a hold */
  giftCents?: number;
  /** How the online part was paid. Absent = settled at the salon. The label
   *  is presentation-safe ("Visa ····4242", "PayPal") — never a full PAN. */
  payment?: { method: PaymentMethod; label: string };
  /** A Prime flexible appointment: extra capacity the shop sells at a premium,
   *  at any time inside opening hours — it never occupies a seat in the grid. */
  isPrime?: boolean;
  /** Set when the customer moved it themselves — the shop's bell tells them. */
  movedAt?: number;
  movedFromStartsAt?: number;
  /** Set when the SHOP moved the time — the customer's bell tells them. */
  shopMovedAt?: number;
  /** Set when the shop handed the appointment to a different stylist. */
  reassignedAt?: number;
  /** Standing appointment: every booking in the series shares the first
   *  booking's id here, so the group is recognisable from any member. */
  seriesId?: string;
  /** Booked together: both seats of a pair share the first booking's id. */
  duoId?: string;
  /** The customer's own note-to-self about this visit — never shown to the shop. */
  customerMemo?: string;
  /** This visit was the stamp card's free one — it consumes a reward and earns no stamp. */
  stampFree?: boolean;
  /** This visit was paid by a prepaid 5er-Karte. */
  packageId?: string;
  /** A saved person on the booking device this visit is for. */
  forPersonId?: string;
  /** Late shop-side cancel/move: the automatic sorry-voucher minted for it. */
  goodwill?: { code: string; at: number };
  /** The customer tapped "I'm here" — the floor sees an arrived dot. */
  checkedInAt?: number;
  /** A flagged service without a recent patch test at this shop — the floor sees it. */
  needsPatchTest?: boolean;
  /** A consultation-first treatment booked without a prior consultation here. */
  needsConsult?: boolean;
  /**
   * An 18+ service (tattoo, piercing). The device only vouches for its own
   * declared age, so EVERY such booking carries the flag — the studio checks
   * ID at the door, which is how the law is actually satisfied. Bookings
   * declared for a minor are refused outright before this is ever set.
   */
  needsIdCheck?: boolean;
  /** What the visit is for ("wedding", "interview") — context for the chair. */
  occasion?: Occasion;
  /** Customer announced they are running this many minutes late. */
  lateByMin?: number;
  /** "This is what I mean" — inspiration pictures the stylist should see. */
  refPhotos?: ShopPhoto[];
  /** The consent the shop required for this treatment, as signed. */
  consent?: { text: string; name: string; at: number };
  /** Why the visit was called off — asked once, at the cancel. */
  cancelReason?: CancelReason;
  /** Shelf products sold with the visit. */
  retail?: Array<{ itemId: string; name: string; priceCents: number; qty: number }>;
  /** When the floor marked the visit done — the other end of a real duration. */
  completedAt?: number;
  /**
   * How a visit settled at the counter. Only set for bookings that were not
   * paid online: 'cash' belongs in the drawer at day close, 'card' does not.
   */
  settledBy?: 'cash' | 'card';
  /**
   * Stripe's own handle on the money, when a real processor took it. Kept so a
   * refund can be given back through the same rails the payment arrived on
   * rather than only being written down in our books.
   */
  stripe?: { sessionId: string; paymentIntentId: string; chargedCents: number; refundedCents: number };
  /** The visit is for a minor; the named adult answers for it. */
  minor?: { guardianName: string };
  /**
   * What the person needs from the visit, copied from their care profile at
   * booking. Stored as the structured flags — the floor's one-line summary is
   * composed at render time in the viewer's language.
   */
  access?: AccessNeeds;
  /** Customer-private: "do exactly this again next time". */
  wouldRepeat?: boolean;
  /** The birthday-window perk applied to this booking. */
  birthdayPerk?: boolean;
  /** Rezeptkarte: the colour formula this visit used, written by the stylist. */
  techRecord?: TechRecord;
  createdAt: number;
}

/**
 * StyleNow's own fee for a booking, fixed when the seat is held.
 * due → paid (always online, before the booking is confirmed) → refund_due →
 * refunded (the salon called the visit off, or the booking never came about).
 */
export interface BookingFee {
  cents: number;
  status: 'due' | 'paid' | 'refund_due' | 'refunded';
  /** the Stripe checkout and payment it was part of; absent in the demo checkout */
  sessionId?: string;
  paymentIntentId?: string;
  /** masked card label, demo checkout only */
  label?: string;
  paidAt?: number;
}

/** The fee must be worth charging (Stripe takes nothing below €0.50) and small enough to be a booking fee. */
export const BOOKING_FEE_MIN_CENTS = 50;
export const BOOKING_FEE_MAX_CENTS = 500;
export const BOOKING_FEE_DEFAULT_CENTS = 150;
const bookingFeeOk = (c: unknown): c is number => Number.isInteger(c) && (c as number) >= BOOKING_FEE_MIN_CENTS && (c as number) <= BOOKING_FEE_MAX_CENTS;

/** What a colourist writes on the card so any stand-in can mix the same. */
export interface TechRecord {
  formula: string;
  developer?: string;
  processingMin?: number;
  note?: string;
  byStaffId: string;
  at: number;
}

export interface WaitlistEntry {
  id: string;
  deviceId: string;
  shopId: string;
  serviceIds: string[];
  isoDate: string;
  createdAt: number;
  /** The shop proposed this exact start; it lapses quietly after 30 minutes. */
  offer?: { startsAt: number; offeredAt: number; expiresAt: number };
}

export interface ShopLocation {
  id: string;
  label: string;
  street: string;
  zip: string;
  city: string;
  district: string;
}

/** Same shape as the seed staff, plus location and the HR record. */
export interface StaffMember {
  id: string;
  name: string;
  role: { en: string; de: string };
  tier: 'senior' | 'stylist';
  shifts: Partial<Record<number, Array<{ startMin: number; endMin: number }>>>;
  locationId?: string;
  // HR
  email?: string;
  phone?: string;
  employedSince?: string; // YYYY-MM-DD
  weeklyHours?: number;   // contracted hours per week
  notes?: string;
  /** share of own completed service revenue paid as commission */
  commissionPercent?: number;
  /** ISO 639-1 codes the person can serve customers in ("de", "en", "tr"…) */
  languages?: string[];
}

export type AbsenceKind = 'vacation' | 'sick' | 'training' | 'other';

export interface Absence {
  id: string;
  staffId: string;
  from: string; // YYYY-MM-DD inclusive
  to: string;   // YYYY-MM-DD inclusive
  kind: AbsenceKind;
  note?: string;
  /** Absent = approved: entries the shop typed in predate requests and stand. */
  status?: 'pending' | 'approved';
  /** When the employee asked — set on requests, drives the shop's notice. */
  requestedAt?: number;
}

/** A day the whole shop is shut — public holiday, renovation, team offsite. */
export interface ShopClosure {
  id: string;
  shopId: string;
  from: string; // YYYY-MM-DD inclusive
  to: string;   // YYYY-MM-DD inclusive
  reason: string;
}

/** The structured half of a review — countable, comparable, per stylist. */
export type ReviewTag = 'on_time' | 'great_result' | 'clean' | 'friendly' | 'would_return';
export const REVIEW_TAGS: ReviewTag[] = ['on_time', 'great_result', 'clean', 'friendly', 'would_return'];

/** One movement of physical money — the Kassenbuch line. */
export interface CashEntry {
  id: string;
  kind: 'float' | 'expense' | 'tip_payout' | 'correction' | 'count';
  amountCents: number;
  note?: string;
  at: number;
}

/** A 5er-Karte the shop sells: N of one service for a bundle price. */
export interface PackageOffer {
  id: string;
  serviceId: string;
  count: number;
  priceCents: number;
}

/** A bought card. Uses are DERIVED from bookings carrying packageId. */
export interface OwnedPackage {
  id: string;
  offerId: string;
  shopId: string;
  serviceId: string;
  deviceId: string;
  total: number;
  pricePaidCents: number;
  purchasedAt: number;
  payment?: { method: PaymentMethod; label: string };
}

/** The club a shop runs: a flat monthly fee for a standing discount. */
export interface MembershipOffer {
  priceCents: number;
  discountPct: number;
}

export interface Membership {
  shopId: string;
  deviceId: string;
  since: number;
  priceCents: number;
  discountPct: number;
}

/** "Tell me when Yara has a free Saturday" — a standing constraint, watched. */
export interface AvailabilityWatch {
  id: string;
  deviceId: string;
  shopId: string;
  serviceId: string;
  staffId: string | null;
  /** 1=Mon … 7=Sun; null = any day */
  dow: number | null;
  createdAt: number;
}

/** One shelf item of the back bar. */
export interface StockItem {
  id: string;
  name: string;
  /** whole units on the shelf (tubes, bottles, boxes) */
  level: number;
  /** the shopping list starts here */
  reorderAt: number;
  /** rough units a colour service consumes — feeds the depletion hint */
  perColourUse?: number;
}

export type DisputeKind = 'result' | 'fee' | 'other';

/** A complaint with a paper trail, instead of an argument at the till. */
export interface Dispute {
  id: string;
  bookingId: string;
  shopId: string;
  deviceId: string;
  kind: DisputeKind;
  text: string;
  at: number;
  status: 'open' | 'resolved';
  resolution?: { kind: 'redo' | 'goodwill' | 'declined'; note?: string; at: number };
}

/**
 * A company's bulk gift-card order: N codes at a volume discount, one invoice
 * line. The cards themselves are ordinary gift cards — employees redeem them
 * at checkout like any other code.
 */
export interface CorporateBatch {
  id: string;
  shopId: string;
  deviceId: string;
  company: string;
  count: number;
  /** face value per card */
  amountCents: number;
  /** what the company actually paid, after the volume discount */
  paidCents: number;
  discountPct: number;
  codes: string[];
  createdAt: number;
}

/** The physical bottlenecks a salon has besides stylists. 0 = not tracked. */
export interface ShopResources {
  basins: number;
  colourStations: number;
}

/** Allergies and patch tests travel with the person, not the booking. */
export interface CareProfile {
  allergies: string[];
  patchTests: Array<{ shopId: string; iso: string }>;
  /** MM-DD — the year is nobody's business, the perk only needs the day. */
  birthday?: string;
  /** what a visit needs to actually work for this person */
  access?: AccessNeeds;
}

export interface AccessNeeds {
  wheelchair?: boolean;
  quiet?: boolean;
  extraTime?: boolean;
  /** prefers written contact only (e.g. deaf or hard of hearing customers) */
  writtenOnly?: boolean;
  note?: string;
}

/** What the premises can honestly promise. */
export interface AccessFacts {
  stepFree: boolean;
  wheelchairWC: boolean;
  quietCorner: boolean;
}

/** A walk-in waiting for a chair — the paper list by the till, kept honestly. */
export interface WalkInEntry {
  id: string;
  name: string;
  serviceIds: string[];
  arrivedAt: number;
  state: 'queued' | 'serving' | 'done';
}

/** One line in the Übergabebuch — what the next shift must know. */
export interface LogEntry {
  id: string;
  isoDate: string;
  authorStaffId: string;
  text: string;
  pinned?: boolean;
  /** staff ids who marked it read — the handover is only done when seen */
  ackBy: string[];
  at: number;
}

/** An opening/closing routine the team ticks off, day by day. */
export interface ChecklistTemplate {
  id: string;
  kind: 'opening' | 'closing' | 'weekly';
  items: Array<{ id: string; label: string }>;
}

export interface ChecklistTick {
  itemId: string;
  staffId: string;
  at: number;
}

/** Someone this device books for besides themselves — a child, a parent, a friend. */
export interface SavedPerson {
  id: string;
  name: string;
  emoji?: string;
  note?: string;
}

export interface ShopApplication {
  id: string;
  deviceId: string;
  status: 'pending' | 'approved' | 'rejected';
  data: Record<string, unknown>;
  createdAt: number;
  /** The live salon an approved application became. */
  shopId?: string;
  decidedAt?: number;
  rejectReason?: string;
}

interface State {
  bookings: Map<string, Booking>;
  idempotency: Map<string, unknown>;
  ruleDisabled: Set<string>;
  serviceOverrides: Map<string, Partial<SeedService>>;
  waitlist: Map<string, WaitlistEntry>;
  applications: Map<string, ShopApplication>;
  shopLogos: Map<string, string>;
  shopPhotos: Map<string, ShopPhoto[]>; // shopId → gallery, first one is the cover
  customCategories: Map<string, string>; // id → label
  shopOwners: Map<string, string>; // shopId → ownerKey (account email or device)
  shopMembers: Map<string, string[]>; // demo shops: further owner keys that joined without displacing the owner
  registeredShops: Map<string, SeedShop>; // salons that signed up through the partner form
  payoutAccounts: Map<string, PayoutAccount>; // shopId → the salon's Stripe connected account
  leads: Map<string, Lead>; // salons we'd like to invite (sales list, never public)
  accounts: Map<string, Account>; // email → login (server mode; password hash only)
  authTokens: Map<string, AuthToken>; // sha256(token) → password-reset / email-verify token
  serverSecret: string; // signs session cookies when STYLENOW_SESSION_SECRET is unset
  staffLogins: Map<string, StaffLogin[]>; // shopId → team members who may sign in to My day
  commissionOwed: Map<string, number>; // shopId → commission on pay-at-salon visits, netted from the next payout
  salonReferrals: SalonReferral[]; // salon-invites-salon: who brought whom
  referralWins: Array<{ referrer: string; friend: string; at: number }>; // a friend's first completed visit
  bizInviteWins: Array<{ referrer: string; shopId: string; at: number }>; // a customer brought a business onto StyleNow
  bonusFreeMonths: Map<string, number>; // shopId → extra commission-free months earned
  pausedShops: Set<string>; // taken off search and booking by the platform
  shopLiveSince: Map<string, string>; // shopId → ISO date it went live (the commission-free months start here)
  platform: PlatformSettings;
  pushSubs: PushSub[]; // phones and browsers that asked for notifications
  pushVapid: { publicKey: string; privateKey: string } | null; // web-push server keys, made once
  customServices: Map<string, SeedService[]>; // shopId → services the shop added
  archivedServices: Set<string>; // services are archived, never dropped (old receipts must render)
  customRules: Map<string, PricingRule[]>; // shopId → rules the shop authored
  deletedRules: Set<string>;
  customStaff: Map<string, StaffMember[]>; // shopId → team members the shop added
  staffOverrides: Map<string, Partial<StaffMember>>; // edits to any team member
  archivedStaff: Set<string>;
  shopLocations: Map<string, ShopLocation[]>; // shopId → branches (Standorte)
  absences: Map<string, Absence[]>; // staffId → holiday / sick / training
  closures: Map<string, ShopClosure[]>; // shopId → days the whole shop is shut
  customerNotes: Map<string, string>; // `${shopId}:${customerKey}` → private note
  importedCustomers: Map<string, ImportedCustomer[]>; // shopId → the customer list a business brought along
  messages: Map<string, Message[]>; // `${shopId}:${customerKey}` → the conversation
  billing: Map<string, BillingProfile>; // shopId → what its receipts must say
  giftCards: Map<string, GiftCard>; // code → the card (balance lives here)
  announcements: Map<string, string>; // shopId → the banner customers see
  vips: Map<string, string[]>; // shopId → customer keys the shop starred
  stampSettings: Map<string, { enabled: boolean; required: number }>; // shopId → loyalty stamp card
  goals: Map<string, number>; // shopId → monthly revenue goal in cents
  quietDiscounts: Map<string, number>; // shopId → percent off in the two emptiest day-parts
  bundleDiscounts: Map<string, number>; // shopId → percent off when 2+ services book together
  payAtSalon: Map<string, boolean>; // shopId → may a guest settle at the counter instead of online
  cardHold: Map<string, boolean>; // shopId → pay-at-salon bookings need a card on file against no-shows
  autoMessages: Map<string, AutoMessages>; // shopId → which follow-up emails go out by themselves
  mailOptOut: Set<string>; // `${shopId}:${email}` — never write to them again for this business
  calendarFeeds: Map<string, CalendarFeed>; // secret token → whose appointments it shows
  consentTexts: Map<string, string>; // shopId → what a flagged treatment must have signed
  arrivalNotes: Map<string, string>; // shopId → floor, door code, how to find us (confirmed guests only)
  retailItems: Map<string, RetailItem[]>; // shopId → the shelf, priced for the till
  follows: Map<string, string[]>; // deviceId → staff ids this device follows
  people: Map<string, SavedPerson[]>; // deviceId → family & friends the device books for
  walkIns: Map<string, WalkInEntry[]>; // shopId → today's Laufkundschaft queue
  logEntries: Map<string, LogEntry[]>; // shopId → the Übergabebuch (team logbook)
  checklists: Map<string, ChecklistTemplate[]>; // shopId → opening/closing checklists
  checklistTicks: Map<string, ChecklistTick[]>; // `${shopId}:${iso}` → what got done that day
  cashEntries: Map<string, CashEntry[]>; // `${shopId}:${iso}` → the day's Kassenbuch
  careProfiles: Map<string, CareProfile>; // deviceId → allergies & patch tests
  resources: Map<string, ShopResources>; // shopId → how many basins / colour stations exist
  packageOffers: Map<string, PackageOffer[]>; // shopId → the 5er-Karten it sells
  packages: Map<string, OwnedPackage>; // packageId → who owns how many of what
  membershipOffers: Map<string, MembershipOffer>; // shopId → the club it runs
  memberships: Map<string, Membership>; // `${deviceId}:${shopId}` → active membership
  accessFacts: Map<string, AccessFacts>; // shopId → what the premises can promise
  birthdayPerks: Map<string, number>; // shopId → percent off in the birthday window
  watches: Map<string, AvailabilityWatch>; // watchId → "tell me when Yara has a Saturday"
  staffPhotos: Map<string, ShopPhoto[]>; // staffId → portfolio (work photos)
  stock: Map<string, StockItem[]>; // shopId → the back-bar shelf
  disputes: Map<string, Dispute>; // disputeId → a complaint and what became of it
  corporate: Map<string, CorporateBatch>; // batchId → a company's bulk gift-card order
  referralCodes: Map<string, string>; // REF-code → the device that owns it
  exitFeedback: ExitFeedback[]; // why people deleted an account or dropped a shop
  seq: number;
}

/**
 * A photo of the salon.
 *
 * Stored as a data URL because the demo has no object store; the uploader
 * downscales hard before it ever gets here (see lib/image.ts) precisely
 * because this ends up in localStorage next to everybody's bookings.
 */
export interface ShopPhoto {
  id: string;
  dataUrl: string;
  caption: string;
  addedAt: number;
}

/** Answers collected before a deletion — the only chance to ask. */
export interface ExitFeedback {
  id: string;
  kind: 'account' | 'shop';
  /** email for an account, shop id for a shop — kept so support can follow up */
  subject: string;
  answers: Record<string, string>;
  at: number;
}

// Survives Next.js dev-server HMR; resets on process restart (demo only).
const g = globalThis as typeof globalThis & { __stylenow?: State };
const state: State =
  g.__stylenow ??
  (g.__stylenow = {
    bookings: new Map(),
    idempotency: new Map(),
    ruleDisabled: new Set(),
    serviceOverrides: new Map(),
    waitlist: new Map(),
    applications: new Map(),
    shopLogos: new Map(),
    shopPhotos: new Map(),
    customCategories: new Map(),
    shopOwners: new Map(),
    shopMembers: new Map(),
    registeredShops: new Map(),
    payoutAccounts: new Map(),
    leads: new Map(),
    accounts: new Map(),
    authTokens: new Map(),
    serverSecret: '',
    staffLogins: new Map(),
    commissionOwed: new Map(),
    salonReferrals: [],
    referralWins: [],
    bizInviteWins: [],
    bonusFreeMonths: new Map(),
    pausedShops: new Set(),
    shopLiveSince: new Map(),
    platform: { requireApproval: false, ownCustomersFree: true, germanCash: false, commissionFrom: null, bookingFeeOn: false, bookingFeeCents: BOOKING_FEE_DEFAULT_CENTS },
    pushSubs: [],
    pushVapid: null,
    customServices: new Map(),
    archivedServices: new Set(),
    customRules: new Map(),
    deletedRules: new Set(),
    customStaff: new Map(),
    staffOverrides: new Map(),
    archivedStaff: new Set(),
    shopLocations: new Map(),
    absences: new Map(),
    closures: new Map(),
    customerNotes: new Map(),
    importedCustomers: new Map(),
    messages: new Map(),
    billing: new Map(),
    giftCards: new Map(),
    announcements: new Map(),
    vips: new Map(),
    stampSettings: new Map(),
    goals: new Map(),
    quietDiscounts: new Map(),
    bundleDiscounts: new Map(),
    payAtSalon: new Map(),
    cardHold: new Map(),
    autoMessages: new Map(),
    mailOptOut: new Set(),
    calendarFeeds: new Map(),
    consentTexts: new Map(),
    arrivalNotes: new Map(),
    retailItems: new Map(),
    follows: new Map(),
    people: new Map(),
    walkIns: new Map(),
    logEntries: new Map(),
    checklists: new Map(),
    checklistTicks: new Map(),
    cashEntries: new Map(),
    careProfiles: new Map(),
    resources: new Map(),
    packageOffers: new Map(),
    packages: new Map(),
    membershipOffers: new Map(),
    memberships: new Map(),
    accessFacts: new Map(),
    birthdayPerks: new Map(),
    watches: new Map(),
    staffPhotos: new Map(),
    stock: new Map(),
    disputes: new Map(),
    corporate: new Map(),
    referralCodes: new Map(),
    exitFeedback: [],
    seq: 1,
  });

// ---------------------------------------------------------------------------
// persistence — in the browser (static/local mode) state survives reloads via
// localStorage; on the server it goes to the attached sink (see below).
// ---------------------------------------------------------------------------

const IS_BROWSER = typeof window !== 'undefined';
const LS_KEY = 'sn-state-v1';
let persistenceEnabled = IS_BROWSER;

/**
 * Where the server process keeps its state: a database or a file, attached
 * once at start-up (src/instrumentation.ts → lib/server-persistence.ts).
 * Next loads this module separately into each route bundle, so the sink
 * lives on globalThis like the state itself — every copy saves to the same
 * place.
 */
type ServerSink = { save: (json: string) => void };
const sinkHolder = globalThis as typeof globalThis & { __stylenowSink?: ServerSink | null };

/** Server only: restore a saved snapshot, then send every later change to `save`. */
export function attachServerStore(initial: string | null, save: (json: string) => void): void {
  if (IS_BROWSER) return;
  if (initial) restoreSnapshot(initial);
  sinkHolder.__stylenowSink = { save };
}

export function setLocalPersistence(on: boolean): void {
  persistenceEnabled = IS_BROWSER && on;
}

/** Bumped on every mutation so the derived-view caches below can invalidate. */
let stateVersion = 0;

/**
 * Returns whether the write actually landed.
 *
 * Almost every caller can ignore this: losing a booking to a full disk is
 * already handled by the server transports, and in the local demo there is
 * nothing better to do than carry on in memory. Photos are the exception —
 * they are the first thing big enough to fill the quota on their own, and an
 * owner who uploads six pictures and finds them gone tomorrow deserved to be
 * told at upload time. So the failure is reported rather than swallowed, and
 * addShopPhoto below rolls back and says so.
 */
function persist(): boolean {
  stateVersion += 1;
  const sink = IS_BROWSER ? null : sinkHolder.__stylenowSink;
  if (!persistenceEnabled && !sink) return true;
  try {
    const write = (json: string) => (sink ? sink.save(json) : localStorage.setItem(LS_KEY, json));
    write(
      JSON.stringify({
        bookings: [...state.bookings.values()],
        ruleDisabled: [...state.ruleDisabled],
        serviceOverrides: [...state.serviceOverrides.entries()],
        waitlist: [...state.waitlist.values()],
        applications: [...state.applications.values()],
        shopLogos: [...state.shopLogos.entries()],
        shopPhotos: [...state.shopPhotos.entries()],
        customCategories: [...state.customCategories.entries()],
        shopOwners: [...state.shopOwners.entries()],
        shopMembers: [...state.shopMembers.entries()],
        registeredShops: [...state.registeredShops.entries()],
        payoutAccounts: [...state.payoutAccounts.entries()],
        leads: [...state.leads.entries()],
        accounts: [...state.accounts.entries()],
        authTokens: [...state.authTokens.entries()],
        serverSecret: state.serverSecret,
        staffLogins: [...state.staffLogins.entries()],
        commissionOwed: [...state.commissionOwed.entries()],
        salonReferrals: state.salonReferrals,
        referralWins: state.referralWins,
        bizInviteWins: state.bizInviteWins,
        bonusFreeMonths: [...state.bonusFreeMonths.entries()],
        pausedShops: [...state.pausedShops],
        shopLiveSince: [...state.shopLiveSince.entries()],
        platform: state.platform,
        pushSubs: state.pushSubs,
        pushVapid: state.pushVapid,
        customServices: [...state.customServices.entries()],
        archivedServices: [...state.archivedServices],
        customRules: [...state.customRules.entries()],
        deletedRules: [...state.deletedRules],
        customStaff: [...state.customStaff.entries()],
        staffOverrides: [...state.staffOverrides.entries()],
        archivedStaff: [...state.archivedStaff],
        shopLocations: [...state.shopLocations.entries()],
        absences: [...state.absences.entries()],
        closures: [...state.closures.entries()],
        customerNotes: [...state.customerNotes.entries()],
        importedCustomers: [...state.importedCustomers.entries()],
        messages: [...state.messages.entries()],
        billing: [...state.billing.entries()],
        giftCards: [...state.giftCards.entries()],
        announcements: [...state.announcements.entries()],
        vips: [...state.vips.entries()],
        stampSettings: [...state.stampSettings.entries()],
        goals: [...state.goals.entries()],
        quietDiscounts: [...state.quietDiscounts.entries()],
        bundleDiscounts: [...state.bundleDiscounts.entries()],
        payAtSalon: [...state.payAtSalon.entries()],
        cardHold: [...state.cardHold.entries()],
        autoMessages: [...state.autoMessages.entries()],
        mailOptOut: [...state.mailOptOut],
        calendarFeeds: [...state.calendarFeeds.entries()],
        consentTexts: [...state.consentTexts.entries()],
        arrivalNotes: [...state.arrivalNotes.entries()],
        retailItems: [...state.retailItems.entries()],
        follows: [...state.follows.entries()],
        people: [...state.people.entries()],
        walkIns: [...state.walkIns.entries()],
        logEntries: [...state.logEntries.entries()],
        checklists: [...state.checklists.entries()],
        checklistTicks: [...state.checklistTicks.entries()],
        cashEntries: [...state.cashEntries.entries()],
        careProfiles: [...state.careProfiles.entries()],
        resources: [...state.resources.entries()],
        packageOffers: [...state.packageOffers.entries()],
        packages: [...state.packages.entries()],
        membershipOffers: [...state.membershipOffers.entries()],
        memberships: [...state.memberships.entries()],
        accessFacts: [...state.accessFacts.entries()],
        birthdayPerks: [...state.birthdayPerks.entries()],
        watches: [...state.watches.entries()],
        staffPhotos: [...state.staffPhotos.entries()],
        stock: [...state.stock.entries()],
        disputes: [...state.disputes.entries()],
        corporate: [...state.corporate.entries()],
        referralCodes: [...state.referralCodes.entries()],
        exitFeedback: state.exitFeedback,
        seq: state.seq,
      }),
    );
    return true;
  } catch {
    // quota exceeded / private mode — demo keeps working in memory
    return false;
  }
}

function restoreSnapshot(raw: string | null): void {
  try {
    if (raw) {
      const d = JSON.parse(raw) as {
        bookings: Booking[];
        ruleDisabled: string[];
        serviceOverrides: Array<[string, Partial<SeedService>]>;
        waitlist?: WaitlistEntry[];
        applications?: ShopApplication[];
        shopLogos?: Array<[string, string]>;
        shopPhotos?: Array<[string, ShopPhoto[]]>;
        customCategories?: Array<[string, string]>;
        shopOwners?: Array<[string, string]>;
        shopMembers?: Array<[string, string[]]>;
        registeredShops?: Array<[string, SeedShop]>;
        payoutAccounts?: Array<[string, PayoutAccount]>;
        leads?: Array<[string, Lead]>;
        accounts?: Array<[string, Account]>;
        authTokens?: Array<[string, AuthToken]>;
        serverSecret?: string;
        staffLogins?: Array<[string, StaffLogin[]]>;
        commissionOwed?: Array<[string, number]>;
        salonReferrals?: SalonReferral[];
        referralWins?: Array<{ referrer: string; friend: string; at: number }>;
        bizInviteWins?: Array<{ referrer: string; shopId: string; at: number }>;
        bonusFreeMonths?: Array<[string, number]>;
        pausedShops?: string[];
        shopLiveSince?: Array<[string, string]>;
        platform?: Partial<PlatformSettings>;
        pushSubs?: PushSub[];
        pushVapid?: { publicKey: string; privateKey: string } | null;
        customServices?: Array<[string, SeedService[]]>;
        archivedServices?: string[];
        customRules?: Array<[string, PricingRule[]]>;
        deletedRules?: string[];
        customStaff?: Array<[string, StaffMember[]]>;
        staffOverrides?: Array<[string, Partial<StaffMember>]>;
        archivedStaff?: string[];
        shopLocations?: Array<[string, ShopLocation[]]>;
        absences?: Array<[string, Absence[]]>;
        closures?: Array<[string, ShopClosure[]]>;
        customerNotes?: Array<[string, string]>;
        importedCustomers?: Array<[string, ImportedCustomer[]]>;
        messages?: Array<[string, Message[]]>;
        billing?: Array<[string, BillingProfile]>;
        giftCards?: Array<[string, GiftCard]>;
        announcements?: Array<[string, string]>;
        vips?: Array<[string, string[]]>;
        stampSettings?: Array<[string, { enabled: boolean; required: number }]>;
        goals?: Array<[string, number]>;
        quietDiscounts?: Array<[string, number]>;
        bundleDiscounts?: Array<[string, number]>;
        payAtSalon?: Array<[string, boolean]>;
        cardHold?: Array<[string, boolean]>;
        autoMessages?: Array<[string, AutoMessages]>;
        mailOptOut?: string[];
        calendarFeeds?: Array<[string, CalendarFeed]>;
        consentTexts?: Array<[string, string]>;
        arrivalNotes?: Array<[string, string]>;
        retailItems?: Array<[string, RetailItem[]]>;
        follows?: Array<[string, string[]]>;
        people?: Array<[string, SavedPerson[]]>;
        walkIns?: Array<[string, WalkInEntry[]]>;
        logEntries?: Array<[string, LogEntry[]]>;
        checklists?: Array<[string, ChecklistTemplate[]]>;
        checklistTicks?: Array<[string, ChecklistTick[]]>;
        cashEntries?: Array<[string, CashEntry[]]>;
        careProfiles?: Array<[string, CareProfile]>;
        resources?: Array<[string, ShopResources]>;
        packageOffers?: Array<[string, PackageOffer[]]>;
        packages?: Array<[string, OwnedPackage]>;
        membershipOffers?: Array<[string, MembershipOffer]>;
        memberships?: Array<[string, Membership]>;
        accessFacts?: Array<[string, AccessFacts]>;
        birthdayPerks?: Array<[string, number]>;
        watches?: Array<[string, AvailabilityWatch]>;
        staffPhotos?: Array<[string, ShopPhoto[]]>;
        stock?: Array<[string, StockItem[]]>;
        disputes?: Array<[string, Dispute]>;
        corporate?: Array<[string, CorporateBatch]>;
        referralCodes?: Array<[string, string]>;
        exitFeedback?: ExitFeedback[];
        seq: number;
      };
      state.bookings = new Map(d.bookings.map((b) => [b.id, b]));
      state.ruleDisabled = new Set(d.ruleDisabled);
      state.serviceOverrides = new Map(d.serviceOverrides);
      state.waitlist = new Map((d.waitlist ?? []).map((w) => [w.id, w]));
      state.applications = new Map((d.applications ?? []).map((a) => [a.id, a]));
      state.shopLogos = new Map(d.shopLogos ?? []);
      state.shopPhotos = new Map(d.shopPhotos ?? []);
      state.customCategories = new Map(d.customCategories ?? []);
      state.shopOwners = new Map(d.shopOwners ?? []);
      state.shopMembers = new Map(d.shopMembers ?? []);
      state.registeredShops = new Map(d.registeredShops ?? []);
      state.payoutAccounts = new Map(d.payoutAccounts ?? []);
      state.leads = new Map(d.leads ?? []);
      state.accounts = new Map(d.accounts ?? []);
      state.authTokens = new Map(d.authTokens ?? []);
      state.serverSecret = d.serverSecret ?? '';
      state.staffLogins = new Map(d.staffLogins ?? []);
      state.commissionOwed = new Map(d.commissionOwed ?? []);
      state.salonReferrals = d.salonReferrals ?? [];
      state.referralWins = d.referralWins ?? [];
      state.bizInviteWins = d.bizInviteWins ?? [];
      state.bonusFreeMonths = new Map(d.bonusFreeMonths ?? []);
      state.pausedShops = new Set(d.pausedShops ?? []);
      state.shopLiveSince = new Map(d.shopLiveSince ?? []);
      state.platform = { requireApproval: d.platform?.requireApproval === true, ownCustomersFree: d.platform?.ownCustomersFree !== false, germanCash: d.platform?.germanCash === true, commissionFrom: /^\d{4}-\d{2}-\d{2}$/.test(d.platform?.commissionFrom ?? '') ? d.platform!.commissionFrom! : null, bookingFeeOn: d.platform?.bookingFeeOn === true, bookingFeeCents: bookingFeeOk(d.platform?.bookingFeeCents) ? d.platform!.bookingFeeCents! : BOOKING_FEE_DEFAULT_CENTS };
      state.pushSubs = Array.isArray(d.pushSubs) ? d.pushSubs : [];
      state.pushVapid = d.pushVapid ?? null;
      state.customServices = new Map(d.customServices ?? []);
      state.archivedServices = new Set(d.archivedServices ?? []);
      state.customRules = new Map(d.customRules ?? []);
      state.deletedRules = new Set(d.deletedRules ?? []);
      state.customStaff = new Map(d.customStaff ?? []);
      state.staffOverrides = new Map(d.staffOverrides ?? []);
      state.archivedStaff = new Set(d.archivedStaff ?? []);
      state.shopLocations = new Map(d.shopLocations ?? []);
      state.absences = new Map(d.absences ?? []);
      state.closures = new Map(d.closures ?? []);
      state.customerNotes = new Map(d.customerNotes ?? []);
      state.importedCustomers = new Map(d.importedCustomers ?? []);
      state.messages = new Map(d.messages ?? []);
      state.billing = new Map(d.billing ?? []);
      state.giftCards = new Map(d.giftCards ?? []);
      state.announcements = new Map(d.announcements ?? []);
      state.vips = new Map(d.vips ?? []);
      state.stampSettings = new Map(d.stampSettings ?? []);
      state.goals = new Map(d.goals ?? []);
      state.quietDiscounts = new Map(d.quietDiscounts ?? []);
      state.bundleDiscounts = new Map(d.bundleDiscounts ?? []);
      state.payAtSalon = new Map(d.payAtSalon ?? []);
      state.cardHold = new Map(d.cardHold ?? []);
      state.autoMessages = new Map(d.autoMessages ?? []);
      state.mailOptOut = new Set(d.mailOptOut ?? []);
      state.calendarFeeds = new Map(d.calendarFeeds ?? []);
      state.consentTexts = new Map(d.consentTexts ?? []);
      state.arrivalNotes = new Map(d.arrivalNotes ?? []);
      state.retailItems = new Map(d.retailItems ?? []);
      state.follows = new Map(d.follows ?? []);
      state.people = new Map(d.people ?? []);
      state.walkIns = new Map(d.walkIns ?? []);
      state.logEntries = new Map(d.logEntries ?? []);
      state.checklists = new Map(d.checklists ?? []);
      state.checklistTicks = new Map(d.checklistTicks ?? []);
      state.cashEntries = new Map(d.cashEntries ?? []);
      state.careProfiles = new Map(d.careProfiles ?? []);
      state.resources = new Map(d.resources ?? []);
      state.packageOffers = new Map(d.packageOffers ?? []);
      state.packages = new Map(d.packages ?? []);
      state.membershipOffers = new Map(d.membershipOffers ?? []);
      state.memberships = new Map(d.memberships ?? []);
      state.accessFacts = new Map(d.accessFacts ?? []);
      state.birthdayPerks = new Map(d.birthdayPerks ?? []);
      state.watches = new Map(d.watches ?? []);
      state.staffPhotos = new Map(d.staffPhotos ?? []);
      state.stock = new Map(d.stock ?? []);
      state.disputes = new Map(d.disputes ?? []);
      state.corporate = new Map(d.corporate ?? []);
      state.referralCodes = new Map(d.referralCodes ?? []);
      state.exitFeedback = d.exitFeedback ?? [];
      state.seq = d.seq ?? state.bookings.size + 1;
    }
  } catch {
    // corrupted snapshot — start fresh
  }
}

if (IS_BROWSER && state.bookings.size === 0) {
  try {
    restoreSnapshot(localStorage.getItem(LS_KEY));
  } catch {
    // storage blocked — start fresh
  }
}

// ---------------------------------------------------------------------------
// demo history
//
// A brand-new visitor used to land on a salon with a roster, a menu and no
// past: no customers, no reviews, no revenue, an empty waiting list, and a
// "next up" card with nobody in it. Every screen that summarises the business
// had nothing to summarise, which reads as broken rather than new.
//
// So a first visit gets six weeks of trading written in. It is deterministic —
// same seed, same salon, same history on every device — and it only ever runs
// when there is genuinely nothing stored, so it can never overwrite a real
// booking somebody made. Written straight into state rather than through
// createHold: this is fixture data, not traffic, and it must not consume
// idempotency keys or fight the seat contract for slots it is itself defining.
// ---------------------------------------------------------------------------

/**
 * The handful of regulars a salon actually knows by name, with the private
 * notes it keeps about them.
 */
const DEMO_REGULARS: Array<{ name: string; phone: string; note?: string }> = [
  { name: 'Marie Hoffmann', phone: '+49 170 555 0142', note: 'Colour 7.1, no ammonia. Prefers the window chair.' },
  { name: 'Sofia Brandt', phone: '+49 151 555 0198', note: 'Allergic to bleach — always patch test.' },
  { name: 'Nele Braun', phone: '+49 176 555 0477', note: 'Books 6-weekly, likes the 18:00 slot.' },
  { name: 'Amara Osei', phone: '+49 159 555 0844', note: 'Two no-shows — take a deposit.' },
  { name: 'Jonas Feld', phone: '+49 160 555 0311' },
  { name: 'Ida Roth', phone: '+49 152 555 0620' },
];

// Everyone else. Six weeks of trading is a few hundred visits, and most of them
// are people who came once — drawing every booking from a short list instead
// produced a customer book of ten people with twenty-six visits each, which is
// not a salon, it is a subscription.
const DEMO_FIRST = ['Lena', 'Tobias', 'Hanna', 'Ruben', 'Clara', 'Felix', 'Mila', 'Jonas', 'Emil', 'Greta',
  'Paul', 'Ayse', 'Noah', 'Leonie', 'Milan', 'Frida', 'Anton', 'Yara', 'Theo', 'Juna'];
const DEMO_LAST = ['Weber', 'Vogel', 'Kaiser', 'Lang', 'Schulz', 'Hartmann', 'Neumann', 'Beck', 'Sommer',
  'Winkler', 'Krause', 'Adler', 'Fuchs', 'Brandt', 'Reuter', 'Engel'];

const DEMO_REVIEWS: Array<{ rating: number; text: string }> = [
  { rating: 5, text: 'Understood exactly what I wanted — best balayage I have ever had.' },
  { rating: 5, text: 'Booked at 11:00, sat in the chair at 11:00. Great cut.' },
  { rating: 4, text: 'Lovely space, fair prices, and they never rush you.' },
  { rating: 5, text: 'Third time back. They remember how I like it, which saves the whole conversation.' },
  { rating: 3, text: 'Fine cut but I waited twenty minutes past my slot.' },
  { rating: 5, text: 'Walked out feeling like a different person. Worth every euro.' },
];

/** Fixture bookings for one shop, spread over the past twelve weeks and the next two. */
function seedDemoHistory(shop: SeedShop): void {
  const rand = mulberry32(hash(`demo:${shop.id}`));
  // Built once per shop and reused, so the same person can walk in twice.
  const pool = mulberry32(hash(`pool:${shop.id}`));
  const demoPool: Array<{ name: string; phone: string }> = Array.from({ length: 400 }, (_, i) => {
    const f = DEMO_FIRST[Math.floor(pool() * DEMO_FIRST.length)];
    const l = DEMO_LAST[Math.floor(pool() * DEMO_LAST.length)];
    const n = 1000 + Math.floor(pool() * 8999);
    return { name: `${f} ${l}`, phone: `+49 1${50 + (i % 40)} 555 ${n}` };
  });
  const team = effectiveStaff(shop.id);
  if (team.length === 0 || shop.services.length === 0) return;
  const today = todayIso();

  for (let d = -84; d <= 14; d++) {
    const iso = addDays(today, d);
    if (isShopClosed(shop.id, iso)) continue;
    const dow = isoDow(dayStart(iso));

    for (const staff of team) {
      const shifts = staff.shifts[dow] ?? [];
      if (shifts.length === 0) continue;
      // Busier as the day gets closer to today, thinner in the future — which
      // is what a real book looks like, and what makes "tomorrow is quiet"
      // mean something.
      const density = d < 0 ? 0.55 : d === 0 ? 0.5 : Math.max(0.32 - d * 0.02, 0.08);

      // A colour service can outlast the 90-minute grid; the next visit must
      // wait until the chair is actually free, or the demo book double-books.
      let busyUntil = 0;
      for (const w of shifts) {
        for (let min = w.startMin; min + 60 <= w.endMin; min += 90) {
          if (rand() > density) continue;
          const svc = shop.services[Math.floor(rand() * shop.services.length)];
          // Six in a hundred visits are one of the named regulars — enough for
          // them to come back every couple of weeks, not so many that the book
          // reads like a subscription. Everyone else is drawn from a fixed pool,
          // so repeat visits happen by coincidence the way they really do.
          const person = rand() < 0.06
            ? DEMO_REGULARS[Math.floor(rand() * DEMO_REGULARS.length)]
            : demoPool[Math.floor(rand() * demoPool.length)];
          const startsAt = atMinute(iso, min);
          const durMs = (svc.durationMin + svc.processingGapMin + svc.finishMin) * MIN;
          const price = svc.basePriceCents;

          // Past days are settled: mostly completed, occasionally a no-show or
          // a cancellation, because a book with no friction in it is a fiction.
          const roll = rand();
          const status: BookingStatus =
            d >= 0 ? 'confirmed' : roll < 0.06 ? 'no_show' : roll < 0.11 ? 'cancelled_by_customer' : 'completed';
          if (status === 'cancelled_by_customer' && rand() < 0.5) continue;

          if (startsAt < busyUntil) continue;
          const id = `demo-${shop.id}-${iso}-${staff.id}-${min}`;
          const b: Booking = {
            id,
            reference: `DM-${(hash(id) % 90000 + 10000).toString(36).toUpperCase()}`,
            deviceId: `demo:${shop.id}`,
            shopId: shop.id,
            serviceIds: [svc.id],
            staffId: staff.id,
            startsAt,
            endsAt: startsAt + durMs,
            staffRanges: [{ start: startsAt, end: startsAt + durMs }],
            status,
            holdExpiresAt: null,
            quote: {
              subtotalCents: price,
              travelFeeCents: 0,
              discountCents: 0,
              vatCents: Math.round(price * 0.19),
              totalCents: price,
              depositCents: Math.round((price * shop.depositPercent) / 100),
              breakdown: [{ label: svc.name.en, cents: price }],
            },
            paidCents: status === 'completed' ? price : Math.round((price * shop.depositPercent) / 100),
            guestName: person.name,
            guestPhone: person.phone,
            policySnapshot: shop.policy,
            createdAt: startsAt - 3 * 24 * 60 * MIN,
          };

          // Roughly one completed visit in four leaves a review, which is about
          // what a salon really gets — enough to rate by, few enough that
          // "unanswered reviews" stays a short list worth acting on.
          if (status === 'completed' && rand() < 0.09) {
            const r = DEMO_REVIEWS[Math.floor(rand() * DEMO_REVIEWS.length)];
            b.review = { rating: r.rating, text: r.text, date: iso };
            if (rand() < 0.72) {
              b.reviewReply = { text: 'Thank you — see you next time.', at: addDays(iso, 1) };
            }
          }
          if (status === 'completed' && rand() < 0.3) b.tipCents = 200 + Math.floor(rand() * 6) * 100;

          // Settled the way a real cancellation is: the same policy decides
          // what the shop keeps and what went back.
          if (status === 'no_show' || status === 'cancelled_by_customer') {
            const outcome = cancellationOutcome({
              totalCents: price,
              paidCents: b.paidCents,
              startsAt,
              cancelledAt: status === 'no_show' ? startsAt + 15 * MIN : startsAt - 2 * 24 * 60 * MIN,
              freeUntilHours: shop.policy.freeUntilHours,
              lateFeePercent: shop.policy.lateFeePercent,
              noShowFeePercent: shop.policy.noShowFeePercent,
              isNoShow: status === 'no_show',
              cancelledBy: 'customer',
            });
            b.cancellation = outcome;
            b.refundedCents = outcome.refundCents;
            b.paidCents = Math.max(b.paidCents - outcome.refundCents, 0);
          }

          busyUntil = startsAt + durMs;
          state.bookings.set(id, b);
        }
      }
    }
  }

  // A few people waiting, so the briefing and the waiting list have something
  // real behind them.
  for (const [i, offset] of [1, 2, 4].entries()) {
    const svc = shop.services[i % shop.services.length];
    const id = `demo-wl-${shop.id}-${i}`;
    state.waitlist.set(id, {
      id,
      shopId: shop.id,
      serviceIds: [svc.id],
      isoDate: addDays(today, offset),
      deviceId: `demo:${shop.id}:${i}`,
      createdAt: Date.now() - (i + 1) * 24 * 60 * 60 * 1000,
    });
  }

  // And the private notes a shop builds up about its regulars.
  for (const person of DEMO_REGULARS) {
    if (!person.note) continue;
    state.customerNotes.set(`${shop.id}:p:${person.phone.replace(/[^0-9]/g, '').slice(-8)}`, person.note);
  }
}

/**
 * Only on a genuinely empty first visit. A returning visitor, a restored
 * snapshot, or a synced project all skip this — the demo history must never
 * appear on top of somebody's real book.
 */
export function seedDemoIfEmpty(): void {
  if (state.bookings.size > 0) return;
  for (const shop of SHOPS) seedDemoHistory(shop);
  persist();
}

// ---------------------------------------------------------------------------
// shop configuration as one document
//
// Everything a shop *configures* — its team, branches, roster absences,
// closing days, own services and rules, customer notes, message threads — cut
// out of the global state as one JSON document per shop. It is what the
// owner's backup download contains and what a restore merges back in.
//
// It holds personal data (customer notes, messages). It is handed only to the
// shop's own operator: the backup route checks the owner on the server. It
// must never be published or synced through a channel the public can read.
// ---------------------------------------------------------------------------

export interface ShopConfig {
  owner?: string;
  staff?: StaffMember[];
  staffOverrides?: Array<[string, Partial<StaffMember>]>;
  archivedStaff?: string[];
  locations?: ShopLocation[];
  absences?: Array<[string, Absence[]]>;
  closures?: ShopClosure[];
  services?: SeedService[];
  archivedServices?: string[];
  rules?: PricingRule[];
  deletedRules?: string[];
  customerNotes?: Array<[string, string]>;
  photos?: ShopPhoto[];
  messages?: Array<[string, Message[]]>;
  billing?: BillingProfile;
  announcement?: string;
  vips?: string[];
  goalCents?: number;
  stampCard?: { enabled: boolean; required: number };
  quietDiscountPct?: number;
  bundlePct?: number;
  payAtSalon?: boolean;
  cardHold?: boolean;
  autoMessages?: AutoMessages;
  consentText?: string;
  arrivalNote?: string;
  retailItems?: RetailItem[];
  logEntries?: LogEntry[];
  checklists?: ChecklistTemplate[];
  checklistTicks?: Array<[string, ChecklistTick[]]>;
  cashEntries?: Array<[string, CashEntry[]]>;
  resources?: ShopResources;
  packageOffers?: PackageOffer[];
  membershipOffer?: MembershipOffer;
  accessFacts?: AccessFacts;
  birthdayPerkPct?: number;
  staffPhotos?: Array<[string, ShopPhoto[]]>;
  stock?: StockItem[];
  disputes?: Dispute[];
}

/** Every staff id this shop knows about — seeded, added, or archived. */
function staffIdsOf(shopId: string): Set<string> {
  const shop = shopById(shopId);
  const ids = new Set<string>((shop?.staff ?? []).map((s) => s.id));
  for (const st of state.customStaff.get(shopId) ?? []) ids.add(st.id);
  return ids;
}

function serviceIdsOf(shopId: string): Set<string> {
  const shop = shopById(shopId);
  const ids = new Set<string>((shop?.services ?? []).map((s) => s.id));
  for (const sv of state.customServices.get(shopId) ?? []) ids.add(sv.id);
  return ids;
}

function ruleIdsOf(shopId: string): Set<string> {
  const shop = shopById(shopId);
  const ids = new Set<string>((shop?.pricingRules ?? []).map((r) => r.id));
  for (const r of state.customRules.get(shopId) ?? []) ids.add(r.id);
  return ids;
}

/** Slice this shop's configuration out of the global state. */
export function exportShopConfig(shopId: string): ShopConfig {
  const staffIds = staffIdsOf(shopId);
  const serviceIds = serviceIdsOf(shopId);
  const ruleIds = ruleIdsOf(shopId);
  return {
    owner: state.shopOwners.get(shopId),
    staff: state.customStaff.get(shopId) ?? [],
    staffOverrides: [...state.staffOverrides.entries()].filter(([id]) => staffIds.has(id)),
    archivedStaff: [...state.archivedStaff].filter((id) => staffIds.has(id)),
    locations: state.shopLocations.get(shopId) ?? [],
    absences: [...state.absences.entries()].filter(([id]) => staffIds.has(id)),
    closures: state.closures.get(shopId) ?? [],
    services: state.customServices.get(shopId) ?? [],
    archivedServices: [...state.archivedServices].filter((id) => serviceIds.has(id)),
    rules: state.customRules.get(shopId) ?? [],
    deletedRules: [...state.deletedRules].filter((id) => ruleIds.has(id)),
    customerNotes: [...state.customerNotes.entries()].filter(([k]) => k.startsWith(`${shopId}:`)),
    photos: state.shopPhotos.get(shopId) ?? [],
    messages: [...state.messages.entries()].filter(([k]) => k.startsWith(`${shopId}:`)),
    billing: state.billing.get(shopId),
    announcement: state.announcements.get(shopId),
    vips: state.vips.get(shopId) ?? [],
    goalCents: state.goals.get(shopId),
    stampCard: state.stampSettings.get(shopId),
    quietDiscountPct: state.quietDiscounts.get(shopId),
    // explicit 0, not an absent key: "the promotion is over" must survive
    // a backup/restore and reach a tablet that still holds the old percent
    bundlePct: state.bundleDiscounts.get(shopId) ?? 0,
    payAtSalon: payAtSalonOf(shopId),
    cardHold: cardHoldOf(shopId),
    autoMessages: autoMessagesOf(shopId),
    consentText: state.consentTexts.get(shopId) ?? '',
    arrivalNote: state.arrivalNotes.get(shopId) ?? '',
    retailItems: state.retailItems.get(shopId) ?? [],
    logEntries: state.logEntries.get(shopId) ?? [],
    checklists: state.checklists.get(shopId) ?? [],
    checklistTicks: [...state.checklistTicks.entries()].filter(([k]) => k.startsWith(`${shopId}:`)),
    cashEntries: [...state.cashEntries.entries()].filter(([k]) => k.startsWith(`${shopId}:`)),
    resources: state.resources.get(shopId),
    packageOffers: state.packageOffers.get(shopId) ?? [],
    membershipOffer: state.membershipOffers.get(shopId),
    accessFacts: state.accessFacts.get(shopId),
    birthdayPerkPct: state.birthdayPerks.get(shopId),
    staffPhotos: [...state.staffPhotos.entries()].filter(([id]) => staffIds.has(id)),
    stock: state.stock.get(shopId) ?? [],
    disputes: [...state.disputes.values()].filter((d) => d.shopId === shopId),
  };
}

/**
 * Merge a shop's configuration document (a restored backup) back in,
 * replacing only this shop's slice. Another shop's configuration in the same
 * maps is left alone. The document is untrusted input: values are clamped.
 */
export function applyShopConfig(shopId: string, doc: ShopConfig): void {
  const staffIds = staffIdsOf(shopId);
  const serviceIds = serviceIdsOf(shopId);
  const ruleIds = ruleIdsOf(shopId);

  if (doc.owner) state.shopOwners.set(shopId, doc.owner);
  else state.shopOwners.delete(shopId);

  if (doc.staff) state.customStaff.set(shopId, doc.staff);
  if (doc.locations) state.shopLocations.set(shopId, doc.locations);
  if (doc.closures) state.closures.set(shopId, doc.closures);
  if (doc.services) state.customServices.set(shopId, doc.services);
  if (doc.rules) state.customRules.set(shopId, doc.rules);
  if (doc.photos) state.shopPhotos.set(shopId, doc.photos);
  if (doc.billing) state.billing.set(shopId, doc.billing);
  if (doc.announcement !== undefined) {
    if (doc.announcement) state.announcements.set(shopId, doc.announcement);
    else state.announcements.delete(shopId);
  }
  if (doc.vips) state.vips.set(shopId, doc.vips);
  if (doc.stampCard) state.stampSettings.set(shopId, doc.stampCard);
  if (doc.goalCents !== undefined) {
    if (doc.goalCents > 0) state.goals.set(shopId, doc.goalCents);
    else state.goals.delete(shopId);
  }
  if (doc.quietDiscountPct !== undefined) {
    if (doc.quietDiscountPct > 0) state.quietDiscounts.set(shopId, doc.quietDiscountPct);
    else state.quietDiscounts.delete(shopId);
  }
  // A synced percent is untrusted input like any other: clamp it to the same
  // range the owner's own control enforces, or a bad doc prices work at zero.
  {
    const pct = Math.min(BUNDLE_MAX_PCT, Math.max(0, Math.round(doc.bundlePct ?? 0)));
    if (pct > 0) state.bundleDiscounts.set(shopId, pct);
    else state.bundleDiscounts.delete(shopId); // absent means off, and off must round-trip
  }
  if (doc.payAtSalon !== undefined) state.payAtSalon.set(shopId, Boolean(doc.payAtSalon));
  if (doc.cardHold !== undefined) state.cardHold.set(shopId, Boolean(doc.cardHold));
  if (doc.autoMessages) state.autoMessages.set(shopId, cleanAutoMessages(doc.autoMessages));
  // A synced document is untrusted input like any other — clamp it to the
  // same length its own setter enforces, rather than trust a device that may
  // have written something the setter would have refused.
  if (doc.consentText !== undefined) {
    const clean = typeof doc.consentText === 'string' ? doc.consentText.trim().slice(0, CONSENT_MAX) : '';
    if (clean) state.consentTexts.set(shopId, clean);
    else state.consentTexts.delete(shopId);
  }
  if (doc.arrivalNote !== undefined) {
    const clean = typeof doc.arrivalNote === 'string' ? doc.arrivalNote.trim().slice(0, ARRIVAL_MAX) : '';
    if (clean) state.arrivalNotes.set(shopId, clean);
    else state.arrivalNotes.delete(shopId);
  }
  if (doc.retailItems) {
    // Same shape saveRetailItem enforces: a real name, a whole positive price
    // under the till's cap. addRetail trusts this list outright, so a bad row
    // here would flow straight into a booking's total.
    const clean = doc.retailItems
      .filter(
        (r) =>
          r && typeof r.id === 'string' && r.id &&
          typeof r.name === 'string' && r.name.trim() &&
          Number.isInteger(r.priceCents) && r.priceCents > 0 && r.priceCents <= 50000,
      )
      .map((r) => ({ ...r, name: r.name.trim().slice(0, 60) }));
    state.retailItems.set(shopId, clean);
  }
  if (doc.logEntries) state.logEntries.set(shopId, doc.logEntries);
  if (doc.checklists) state.checklists.set(shopId, doc.checklists);
  if (doc.checklistTicks) {
    for (const k of [...state.checklistTicks.keys()]) if (k.startsWith(`${shopId}:`)) state.checklistTicks.delete(k);
    for (const [k, v] of doc.checklistTicks) state.checklistTicks.set(k, v);
  }
  if (doc.cashEntries) {
    for (const k of [...state.cashEntries.keys()]) if (k.startsWith(`${shopId}:`)) state.cashEntries.delete(k);
    for (const [k, v] of doc.cashEntries) state.cashEntries.set(k, v);
  }
  if (doc.resources !== undefined) {
    if (doc.resources && (doc.resources.basins > 0 || doc.resources.colourStations > 0)) state.resources.set(shopId, doc.resources);
    else state.resources.delete(shopId);
  }
  if (doc.packageOffers) state.packageOffers.set(shopId, doc.packageOffers);
  if (doc.membershipOffer !== undefined) {
    if (doc.membershipOffer && doc.membershipOffer.priceCents > 0) state.membershipOffers.set(shopId, doc.membershipOffer);
    else state.membershipOffers.delete(shopId);
  }
  if (doc.accessFacts !== undefined) {
    if (doc.accessFacts) state.accessFacts.set(shopId, doc.accessFacts);
    else state.accessFacts.delete(shopId);
  }
  if (doc.birthdayPerkPct !== undefined) {
    if (doc.birthdayPerkPct > 0) state.birthdayPerks.set(shopId, doc.birthdayPerkPct);
    else state.birthdayPerks.delete(shopId);
  }
  if (doc.staffPhotos) {
    for (const [id] of doc.staffPhotos) state.staffPhotos.set(id, doc.staffPhotos.find(([k]) => k === id)![1]);
  }
  if (doc.stock) state.stock.set(shopId, doc.stock);
  if (doc.disputes) {
    for (const d of doc.disputes) {
      // Resolved wins: a stale device that still holds the open copy must not
      // resurrect a dispute another device already answered.
      const mine = state.disputes.get(d.id);
      if (mine && mine.status === 'resolved' && d.status !== 'resolved') continue;
      state.disputes.set(d.id, d);
    }
  }

  // Re-derive the ids this shop owns *after* its custom lists landed, so a
  // stylist created on another device is recognised as ours.
  const nextStaffIds = staffIdsOf(shopId);

  if (doc.staffOverrides) {
    for (const [id] of state.staffOverrides) if (staffIds.has(id) || nextStaffIds.has(id)) state.staffOverrides.delete(id);
    for (const [id, patch] of doc.staffOverrides) state.staffOverrides.set(id, patch);
  }
  if (doc.archivedStaff) {
    for (const id of [...state.archivedStaff]) if (staffIds.has(id) || nextStaffIds.has(id)) state.archivedStaff.delete(id);
    for (const id of doc.archivedStaff) state.archivedStaff.add(id);
  }
  if (doc.absences) {
    for (const [id] of state.absences) if (staffIds.has(id) || nextStaffIds.has(id)) state.absences.delete(id);
    for (const [id, list] of doc.absences) state.absences.set(id, list);
  }
  if (doc.archivedServices) {
    const next = serviceIdsOf(shopId);
    for (const id of [...state.archivedServices]) if (serviceIds.has(id) || next.has(id)) state.archivedServices.delete(id);
    for (const id of doc.archivedServices) state.archivedServices.add(id);
  }
  if (doc.deletedRules) {
    const next = ruleIdsOf(shopId);
    for (const id of [...state.deletedRules]) if (ruleIds.has(id) || next.has(id)) state.deletedRules.delete(id);
    for (const id of doc.deletedRules) state.deletedRules.add(id);
  }
  if (doc.customerNotes) {
    for (const k of [...state.customerNotes.keys()]) if (k.startsWith(`${shopId}:`)) state.customerNotes.delete(k);
    for (const [k, v] of doc.customerNotes) state.customerNotes.set(k, v);
  }

  // Conversations merge by message id rather than replace: the customer writes
  // from their own device and the shop from theirs, so a wholesale overwrite
  // would drop whichever side had not synced yet.
  if (doc.messages) {
    for (const [k, incoming] of doc.messages) {
      const have = state.messages.get(k) ?? [];
      const byId = new Map(have.map((m) => [m.id, m]));
      for (const m of incoming) {
        const mine = byId.get(m.id);
        // Later of the two read stamps wins — read is a fact, not an opinion.
        byId.set(m.id, mine ? { ...m, readAt: Math.max(mine.readAt ?? 0, m.readAt ?? 0) || null } : m);
      }
      state.messages.set(k, [...byId.values()].sort((a, b) => a.at - b.at));
    }
  }

  stateVersion += 1;
}

/**
 * Restore from a downloaded backup file. Only this shop's slice is touched,
 * and the result is saved.
 */
export function restoreShopConfig(shopId: string, doc: ShopConfig): void {
  if (!shopById(shopId)) throw new Error('shop_not_found');
  if (!doc || typeof doc !== 'object') throw new Error('bad_backup');
  applyShopConfig(shopId, doc);
  persist();
}

// --- shop ownership: a dashboard only ever shows the operator's own shops ---

export function shopsForOwner(ownerKey: string): string[] {
  const ids = new Set([...state.shopOwners.entries()].filter(([, o]) => o === ownerKey).map(([id]) => id));
  for (const [id, keys] of state.shopMembers) if (keys.includes(ownerKey)) ids.add(id);
  return [...ids];
}

/** Does this key run the shop — as its owner, or as a member of a demo shop? */
export function isShopOwner(shopId: string, ownerKey: string): boolean {
  if (!ownerKey) return false;
  return state.shopOwners.get(shopId) === ownerKey || (state.shopMembers.get(shopId) ?? []).includes(ownerKey);
}

/**
 * A shop belongs to whoever claims it first. The seeded demo shops are shared
 * on purpose — everyone trying the dashboard joins as a member — but a real
 * shop that already has an owner cannot be taken over by claiming it again.
 */
export function claimShop(shopId: string, ownerKey: string): void {
  const owner = state.shopOwners.get(shopId);
  if (!owner || owner === ownerKey) {
    state.shopOwners.set(shopId, ownerKey);
  } else if (SHOPS.some((s) => s.id === shopId)) {
    const keys = state.shopMembers.get(shopId) ?? [];
    if (!keys.includes(ownerKey)) state.shopMembers.set(shopId, [...keys, ownerKey]);
  } else {
    throw new Error('already_owned');
  }
  persist();
}

/** Let go of a shop: the owner frees it; a demo member only leaves it. */
export function releaseShop(shopId: string, ownerKey?: string): void {
  if (ownerKey === undefined || state.shopOwners.get(shopId) === ownerKey) {
    state.shopOwners.delete(shopId);
  } else {
    const keys = (state.shopMembers.get(shopId) ?? []).filter((k) => k !== ownerKey);
    if (keys.length) state.shopMembers.set(shopId, keys);
    else state.shopMembers.delete(shopId);
  }
  persist();
}

export function customCategories(): Array<{ id: string; label: string }> {
  return [...state.customCategories.entries()].map(([id, label]) => ({ id, label }));
}

/** A company adds a missing category; it becomes selectable for everyone. */
export function addCustomCategory(label: string): { id: string; label: string } {
  const clean = label.trim().slice(0, 40);
  const id = `custom-${clean.toLowerCase().replace(/[^a-z0-9äöüß]+/gi, '-').replace(/^-+|-+$/g, '')}`;
  if (!state.customCategories.has(id)) {
    state.customCategories.set(id, clean);
    persist();
  }
  return { id, label: state.customCategories.get(id)! };
}

export function getShopLogo(shopId: string): string | null {
  return state.shopLogos.get(shopId) ?? null;
}

export function setShopLogo(shopId: string, dataUrl: string | null): void {
  if (dataUrl) state.shopLogos.set(shopId, dataUrl);
  else state.shopLogos.delete(shopId);
  persist();
}

// --- photos of the salon ---------------------------------------------------

/**
 * Six is the cap, and it is not arbitrary.
 *
 * Every photo lives in the same localStorage record as every booking, so an
 * unbounded gallery is a way to lose the shop's diary. Six also happens to be
 * about as many pictures as anybody looks at before deciding — past that a
 * gallery is a slideshow nobody finishes.
 */
export const MAX_SHOP_PHOTOS = 6;

/** Thrown when the browser refused to store the picture. */
export class PhotoStorageFull extends Error {
  constructor() {
    super('photo_storage_full');
    this.name = 'PhotoStorageFull';
  }
}

export function shopPhotos(shopId: string): ShopPhoto[] {
  return state.shopPhotos.get(shopId) ?? [];
}

/** The picture that represents the shop in the feed and at the top of its page. */
export function shopCover(shopId: string): string | null {
  return state.shopPhotos.get(shopId)?.[0]?.dataUrl ?? null;
}

export function addShopPhoto(shopId: string, dataUrl: string, caption = ''): ShopPhoto {
  const before = shopPhotos(shopId);
  if (before.length >= MAX_SHOP_PHOTOS) throw new Error('photo_limit');
  const photo: ShopPhoto = {
    id: `ph-${state.seq++}-${Date.now().toString(36)}`,
    dataUrl,
    caption: caption.trim().slice(0, 90),
    addedAt: Date.now(),
  };
  state.shopPhotos.set(shopId, [...before, photo]);
  if (!persist()) {
    // Put the gallery back the way it was: a photo that is only in memory
    // would vanish on the next reload with no explanation.
    state.shopPhotos.set(shopId, before);
    persist();
    throw new PhotoStorageFull();
  }
  return photo;
}

export function removeShopPhoto(shopId: string, photoId: string): void {
  state.shopPhotos.set(shopId, shopPhotos(shopId).filter((p) => p.id !== photoId));
  persist();
}

/** Promote a photo to the front — the front one is the cover, everywhere. */
export function makeShopCover(shopId: string, photoId: string): void {
  const list = shopPhotos(shopId);
  const hit = list.find((p) => p.id === photoId);
  if (!hit) return;
  state.shopPhotos.set(shopId, [hit, ...list.filter((p) => p.id !== photoId)]);
  persist();
}

export function captionShopPhoto(shopId: string, photoId: string, caption: string): void {
  state.shopPhotos.set(
    shopId,
    shopPhotos(shopId).map((p) => (p.id === photoId ? { ...p, caption: caption.trim().slice(0, 90) } : p)),
  );
  persist();
}

export function ruleDisabledIds(): string[] {
  return [...state.ruleDisabled];
}

export function serviceOverrideEntries(): Array<[string, Partial<SeedService>]> {
  return [...state.serviceOverrides.entries()];
}

/** Roll back a booking that was created as part of a group and must not stand alone. */
export function deleteBooking(id: string): void {
  state.bookings.delete(id);
  persist();
}

// ---------------------------------------------------------------------------
// shop lookups
// ---------------------------------------------------------------------------

/** Every salon: the seeded ones plus those that registered through the partner form. */
export function allShops(): SeedShop[] {
  return state.registeredShops.size ? [...SHOPS, ...state.registeredShops.values()] : SHOPS;
}
export function shopBySlug(slug: string): SeedShop | undefined {
  return SHOPS.find((s) => s.slug === slug) ?? [...state.registeredShops.values()].find((s) => s.slug === slug);
}
export function shopById(id: string): SeedShop | undefined {
  return SHOPS.find((s) => s.id === id) ?? state.registeredShops.get(id);
}
export function isShopPaused(shopId: string): boolean {
  return state.pausedShops.has(shopId);
}

export function serviceOf(shop: SeedShop, serviceId: string): SeedService | undefined {
  const base =
    shop.services.find((s) => s.id === serviceId) ??
    (state.customServices.get(shop.id) ?? []).find((s) => s.id === serviceId);
  if (!base) return undefined;
  const override = state.serviceOverrides.get(serviceId);
  return override ? { ...base, ...override } : base;
}

/** Seed menu + services the shop added, minus archived, with edits applied. */
export const effectiveServices = memoByShop(function effectiveServicesUncached(shopId: string): SeedService[] {
  const shop = shopById(shopId);
  if (!shop) return [];
  return [...shop.services, ...(state.customServices.get(shopId) ?? [])]
    .filter((s) => !state.archivedServices.has(s.id))
    .map((s) => ({ categoryId: shop.category, ...s, ...(state.serviceOverrides.get(s.id) ?? {}) }));
});

/**
 * Derived views (team, menu, rules, branches) are read inside the slot
 * projection's hot loops — once per staff member per day per shop. Rebuilding
 * them every call made the discovery feed take seconds, so they are memoised
 * and invalidated by `stateVersion`.
 */
function memoByShop<T>(fn: (shopId: string) => T): (shopId: string) => T {
  const cache = new Map<string, { v: number; val: T }>();
  return (shopId: string) => {
    const hit = cache.get(shopId);
    if (hit && hit.v === stateVersion) return hit.val;
    const val = fn(shopId);
    cache.set(shopId, { v: stateVersion, val });
    return val;
  };
}

/** Seed team + members the shop added, minus archived, with edits applied. */
export const effectiveStaff = memoByShop(function effectiveStaffUncached(shopId: string): StaffMember[] {
  const shop = shopById(shopId);
  if (!shop) return [];
  const seed: StaffMember[] = shop.staff.map((s) => ({
    id: s.id,
    name: s.name,
    role: s.role,
    tier: s.tier,
    shifts: s.shifts,
  }));
  return [...seed, ...(state.customStaff.get(shopId) ?? [])]
    .filter((s) => !state.archivedStaff.has(s.id))
    .map((s) => ({ ...s, ...(state.staffOverrides.get(s.id) ?? {}) }));
});

export function addStaff(
  shopId: string,
  input: { name: string; role: string; tier?: 'senior' | 'stylist'; locationId?: string },
): StaffMember {
  const member: StaffMember = {
    id: `st-custom-${state.seq++}-${Date.now().toString(36)}`,
    name: input.name,
    role: { en: input.role, de: input.role },
    tier: input.tier ?? 'stylist',
    locationId: input.locationId,
    // Mon–Fri 09:00–18:00 by default; editable per person.
    shifts: Object.fromEntries([1, 2, 3, 4, 5].map((d) => [d, [{ startMin: 9 * 60, endMin: 18 * 60 }]])),
  };
  state.customStaff.set(shopId, [...(state.customStaff.get(shopId) ?? []), member]);
  persist();
  return member;
}

export function patchStaff(shopId: string, staffId: string, patch: Partial<StaffMember>): void {
  if (!effectiveStaff(shopId).some((s) => s.id === staffId)) throw new Error('not_found');
  state.staffOverrides.set(staffId, { ...(state.staffOverrides.get(staffId) ?? {}), ...patch });
  persist();
}

/** Archive: their past bookings must still render with a name. */
export function archiveStaff(shopId: string, staffId: string): void {
  if (effectiveStaff(shopId).length <= 1) throw new Error('last_staff');
  // Archiving somebody with booked customers would orphan those appointments
  // silently. The dashboard resolves them first (reassign or cancel & refund).
  if (bookingConflicts(shopId, { staffId }).length > 0) throw new Error('has_bookings');
  state.archivedStaff.add(staffId);
  persist();
}

/**
 * The bookings a personnel decision would strand.
 *
 * Approving a vacation, adding a closure or archiving a stylist all remove
 * working windows — but the appointments already sold inside those windows do
 * not disappear with them. This lists every live future booking the decision
 * touches, and for a per-stylist question also says which colleagues could
 * take each appointment exactly as it stands (same day, same time, same
 * services), so the front desk can resolve with one tap per row instead of a
 * phone call per customer.
 */
export interface BookingConflict {
  bookingId: string;
  reference: string;
  startsAt: number;
  endsAt: number;
  guestName: string;
  serviceNames: Array<{ en: string; de: string }>;
  staffId: string;
  staffName: string;
  totalCents: number;
  candidates: Array<{ id: string; name: string }>;
}

export function bookingConflicts(
  shopId: string,
  opts: { staffId?: string | null; fromIso?: string; toIso?: string } = {},
): BookingConflict[] {
  const shop = shopById(shopId);
  if (!shop) return [];
  const now = Date.now();
  const team = effectiveStaff(shopId);
  const out: BookingConflict[] = [];

  for (const b of state.bookings.values()) {
    if (b.shopId !== shopId || b.startsAt <= now) continue;
    if (!['confirmed', 'pending_payment'].includes(b.status)) continue;
    if (b.status === 'pending_payment' && (b.holdExpiresAt ?? 0) < now) continue; // dead hold
    // Prime bookings hold no seat, so no stylist's absence can strand them.
    if (b.isPrime) continue;
    if (opts.staffId && b.staffId !== opts.staffId) continue;
    const iso = isoDateOf(b.startsAt);
    if (opts.fromIso && iso < opts.fromIso) continue;
    if (opts.toIso && iso > opts.toIso) continue;

    const services = b.serviceIds
      .map((id) => serviceOf(shop, id))
      .filter((x): x is SeedService => Boolean(x));
    const timing = aggregate(services);
    const held = occupancyForBasket(b.startsAt, services, shop.rules);

    // Colleagues only make sense for a per-stylist question; a shop-wide
    // closure shuts everyone, so there is nobody left to hand the visit to.
    const candidates: Array<{ id: string; name: string }> = [];
    if (opts.staffId) {
      for (const st of team) {
        if (st.id === b.staffId) continue;
        const day = staffDayOf(shop, st.id, iso, now);
        const fits = day.working.some(
          (w) => b.startsAt >= w.start && b.startsAt + timing.durationMin * MIN <= w.end,
        );
        if (fits && !held.some((h) => day.busy.some((x) => overlaps(h, x)))) {
          candidates.push({ id: st.id, name: st.name });
        }
      }
    }

    out.push({
      bookingId: b.id,
      reference: b.reference,
      startsAt: b.startsAt,
      endsAt: b.endsAt,
      guestName: b.guestName,
      serviceNames: b.serviceIds.map((id) => serviceOf(shop, id)?.name ?? { en: id, de: id }),
      staffId: b.staffId,
      staffName: team.find((s) => s.id === b.staffId)?.name ?? '—',
      totalCents: b.quote.totalCents,
      candidates,
    });
  }

  return out.sort((a, b) => a.startsAt - b.startsAt);
}

// --- absences: holiday / sick leave / training ------------------------------
//
// An absence removes the person's working windows for those days entirely, so
// the slot projection can never offer a time while they are away — the same
// path the customer feed, the checkout and the dashboard all read from.

export function absencesFor(staffId: string): Absence[] {
  return [...(state.absences.get(staffId) ?? [])].sort((a, b) => (a.from < b.from ? -1 : 1));
}

export function isAbsent(staffId: string, isoDate: string): boolean {
  // A pending request is a question, not a fact: the roster keeps selling the
  // day until somebody who runs the shop says yes.
  return (state.absences.get(staffId) ?? []).some(
    (a) => a.status !== 'pending' && isoDate >= a.from && isoDate <= a.to,
  );
}

export function addAbsence(staffId: string, input: Omit<Absence, 'id' | 'staffId'>): Absence {
  const absence: Absence = { ...input, id: `abs-${state.seq++}-${Date.now().toString(36)}`, staffId };
  state.absences.set(staffId, [...(state.absences.get(staffId) ?? []), absence]);
  persist();
  return absence;
}

/**
 * An employee asks for days off from their own view. It lands as a pending
 * entry on the same absence list the shop already manages — one list, two
 * doors — and blocks nothing until it is approved.
 */
export function requestAbsence(staffId: string, input: Omit<Absence, 'id' | 'staffId' | 'status' | 'requestedAt'>): Absence {
  const absence: Absence = {
    ...input,
    id: `abs-${state.seq++}-${Date.now().toString(36)}`,
    staffId,
    status: 'pending',
    requestedAt: Date.now(),
  };
  state.absences.set(staffId, [...(state.absences.get(staffId) ?? []), absence]);
  persist();
  return absence;
}

export function approveAbsence(staffId: string, absenceId: string): void {
  state.absences.set(
    staffId,
    (state.absences.get(staffId) ?? []).map((a) => (a.id === absenceId ? { ...a, status: 'approved' as const } : a)),
  );
  persist();
}

/** Shop-wide closures: one entry shuts every stylist for those dates. */
export function shopClosures(shopId: string): ShopClosure[] {
  return [...(state.closures.get(shopId) ?? [])].sort((a, b) => a.from.localeCompare(b.from));
}

export function isShopClosed(shopId: string, isoDate: string): boolean {
  return (state.closures.get(shopId) ?? []).some((c) => isoDate >= c.from && isoDate <= c.to);
}

export function addClosure(shopId: string, input: Omit<ShopClosure, 'id' | 'shopId'>): ShopClosure {
  const closure: ShopClosure = { ...input, id: `cls-${state.seq++}-${Date.now().toString(36)}`, shopId };
  state.closures.set(shopId, [...(state.closures.get(shopId) ?? []), closure]);
  persist();
  return closure;
}

export function deleteClosure(shopId: string, closureId: string): void {
  state.closures.set(shopId, (state.closures.get(shopId) ?? []).filter((c) => c.id !== closureId));
  persist();
}

export function deleteAbsence(staffId: string, absenceId: string): void {
  state.absences.set(staffId, (state.absences.get(staffId) ?? []).filter((a) => a.id !== absenceId));
  persist();
}

// ---------------------------------------------------------------------------
// opening hours — what a shop's own page needs to say about itself
// ---------------------------------------------------------------------------

export interface OpeningWindow {
  startMin: number;
  endMin: number;
}

export interface OpeningDay {
  /** ISO weekday, 1 = Monday … 7 = Sunday. */
  dow: number;
  /** Empty means shut that day. */
  windows: OpeningWindow[];
}

/** Merge overlapping or touching windows so two stylists don't read as two shifts. */
function mergeWindows(ws: OpeningWindow[]): OpeningWindow[] {
  const out: OpeningWindow[] = [];
  for (const w of [...ws].sort((a, b) => a.startMin - b.startMin)) {
    const last = out[out.length - 1];
    if (last && w.startMin <= last.endMin) last.endMin = Math.max(last.endMin, w.endMin);
    else out.push({ ...w });
  }
  return out;
}

/**
 * When the shop is open, Monday first.
 *
 * A salon has no opening hours of its own — it is open when somebody is
 * standing behind a chair. Deriving them from the roster keeps the public page
 * honest for free: hire a Saturday stylist and Saturday appears, with no second
 * place for the owner to remember to update.
 */
export function openingHours(shopId: string): OpeningDay[] {
  const byDow = new Map<number, OpeningWindow[]>();
  for (const st of effectiveStaff(shopId)) {
    for (const [key, windows] of Object.entries(st.shifts)) {
      const list = byDow.get(Number(key)) ?? [];
      for (const w of windows ?? []) list.push({ startMin: w.startMin, endMin: w.endMin });
      byDow.set(Number(key), list);
    }
  }
  return [1, 2, 3, 4, 5, 6, 7].map((dow) => ({ dow, windows: mergeWindows(byDow.get(dow) ?? []) }));
}

// --- Prime flexible appointments -------------------------------------------

/**
 * Prime is a product, not a price tag: an *extra* appointment sold on top of
 * the calendar, at any time inside opening hours, for the customer who will
 * pay more to be fitted in. It never occupies a seat — the grid stays exactly
 * as bookable as before, and the shop absorbs the squeeze (that is what the
 * premium buys). Which is also why it carries no staff conflict check: there
 * is nothing to conflict with, because it holds no seat.
 */
export const PRIME_PERCENT = 30;
export const PRIME_MIN_CENTS = 1500;

export class PrimeUnavailable extends Error {
  constructor(reason: 'closed' | 'past') {
    super(reason);
    this.name = 'PrimeUnavailable';
  }
}

/**
 * When Prime can be booked on a date: the shop's opening windows, empty when a
 * closure shuts the whole day. The UI turns these into 15-minute steps.
 */
export function primeWindowsFor(shopId: string, iso: string): OpeningWindow[] {
  if (isShopClosed(shopId, iso)) return [];
  return openingHours(shopId).find((h) => h.dow === isoDow(dayStart(iso)))?.windows ?? [];
}

/** The premium on a basket subtotal, in cents. */
export function primeSurcharge(subtotalCents: number): number {
  return Math.max(Math.round((subtotalCents * PRIME_PERCENT) / 100), PRIME_MIN_CENTS);
}

export interface ShopStatus {
  open: boolean;
  /** Minute of day the doors shut — only when open right now. */
  closesAtMin: number | null;
  /** The next day and time it opens — only when shut. */
  nextOpenIso: string | null;
  nextOpenMin: number | null;
  /** Set when today falls inside a holiday closure, so the page can say why. */
  closedReason: string | null;
}

/** Open or shut this minute, and when that changes. */
export function shopStatus(shopId: string, now = Date.now()): ShopStatus {
  const hours = openingHours(shopId);
  const windowsOn = (iso: string): OpeningWindow[] =>
    isShopClosed(shopId, iso) ? [] : hours.find((h) => h.dow === isoDow(dayStart(iso)))?.windows ?? [];

  const today = isoDateOf(now);
  const nowMin = minuteOfDay(now);
  const shut = { open: false as const, closesAtMin: null };

  const openNow = windowsOn(today).find((w) => nowMin >= w.startMin && nowMin < w.endMin);
  if (openNow) {
    return { open: true, closesAtMin: openNow.endMin, nextOpenIso: null, nextOpenMin: null, closedReason: null };
  }

  const reason =
    (state.closures.get(shopId) ?? []).find((c) => today >= c.from && today <= c.to)?.reason ?? null;

  // Later today first, then forward. Two weeks is long enough to cover a
  // Christmas break; past that "we'll be back" is more honest than a date.
  for (let d = 0; d < 14; d++) {
    const iso = addDays(today, d);
    const next = windowsOn(iso).find((w) => d > 0 || w.startMin > nowMin);
    if (next) return { ...shut, nextOpenIso: iso, nextOpenMin: next.startMin, closedReason: reason };
  }
  return { ...shut, nextOpenIso: null, nextOpenMin: null, closedReason: reason };
}

// --- exit feedback ---------------------------------------------------------

/**
 * Kept deliberately separate from the deleted record: the account row goes
 * away, the reason it went away does not. Nothing here identifies the person
 * beyond the address they typed to confirm, which support needs to answer a
 * "why was I deleted" question later.
 */
export function recordExitFeedback(
  kind: ExitFeedback['kind'],
  subject: string,
  answers: Record<string, string>,
): void {
  state.exitFeedback = [
    ...state.exitFeedback,
    { id: `exit-${state.seq++}-${Date.now().toString(36)}`, kind, subject, answers, at: Date.now() },
  ];
  persist();
}

export function exitFeedback(): ExitFeedback[] {
  return [...state.exitFeedback];
}

// --- locations (Standorte) -------------------------------------------------

export const shopLocations = memoByShop(function shopLocationsUncached(shopId: string): ShopLocation[] {
  const stored = state.shopLocations.get(shopId);
  if (stored && stored.length) return stored;
  // Derive the first branch from the seed address so the list is never empty.
  const shop = shopById(shopId);
  if (!shop) return [];
  const [street = shop.address, rest = ''] = shop.address.split(',').map((x) => x.trim());
  const [zip = '', ...cityParts] = rest.split(' ');
  return [
    {
      id: `loc-${shopId}-main`,
      label: shop.name,
      street,
      zip,
      city: cityParts.join(' ') || 'Berlin',
      district: shop.district,
    },
  ];
});

export function addLocation(shopId: string, input: Omit<ShopLocation, 'id'>): ShopLocation {
  const loc: ShopLocation = { ...input, id: `loc-${state.seq++}-${Date.now().toString(36)}` };
  state.shopLocations.set(shopId, [...shopLocations(shopId), loc]);
  persist();
  return loc;
}

export function patchLocation(shopId: string, locationId: string, patch: Partial<ShopLocation>): void {
  const list = shopLocations(shopId).map((l) => (l.id === locationId ? { ...l, ...patch, id: l.id } : l));
  state.shopLocations.set(shopId, list);
  persist();
}

export function deleteLocation(shopId: string, locationId: string): void {
  const list = shopLocations(shopId);
  if (list.length <= 1) throw new Error('last_location');
  state.shopLocations.set(shopId, list.filter((l) => l.id !== locationId));
  // Staff attached to a removed branch fall back to the first one.
  for (const st of effectiveStaff(shopId)) {
    if (st.locationId === locationId) patchStaff(shopId, st.id, { locationId: undefined });
  }
  persist();
}

/** Seed rules + rules the shop authored, minus deleted. */
export const effectiveRules = memoByShop(function effectiveRulesUncached(shopId: string): PricingRule[] {
  const shop = shopById(shopId);
  if (!shop) return [];
  return [...shop.pricingRules, ...(state.customRules.get(shopId) ?? [])].filter(
    (r) => !state.deletedRules.has(r.id),
  );
});

export function activeRules(shop: SeedShop) {
  return effectiveRules(shop.id).filter((r) => !state.ruleDisabled.has(r.id));
}

// --- service & rule management (available to the shop at any time) ---------

export function addService(
  shopId: string,
  input: {
    name: string;
    emoji: string;
    basePriceCents: number;
    durationMin: number;
    processingGapMin?: number;
    dynamicPricing?: boolean;
    categoryId?: string;
  },
): SeedService {
  const svc: SeedService = {
    id: `svc-custom-${state.seq++}-${Date.now().toString(36)}`,
    emoji: input.emoji || '✨',
    categoryId: input.categoryId ?? shopById(shopId)?.category,
    name: { en: input.name, de: input.name },
    durationMin: Math.max(5, Math.round(input.durationMin)),
    processingGapMin: Math.max(0, Math.round(input.processingGapMin ?? 0)),
    finishMin: 0,
    basePriceCents: Math.max(0, Math.round(input.basePriceCents)),
    vatRateBps: 1900,
    dynamicPricing: input.dynamicPricing ?? false,
  };
  state.customServices.set(shopId, [...(state.customServices.get(shopId) ?? []), svc]);
  persist();
  return svc;
}

/** Archive, never delete: a two-year-old receipt must still render. */
export function archiveService(shopId: string, serviceId: string): void {
  state.archivedServices.add(serviceId);
  persist();
}

export function addPricingRule(shopId: string, rule: Omit<PricingRule, 'id'>): PricingRule {
  const created: PricingRule = { ...rule, id: `pr-custom-${state.seq++}-${Date.now().toString(36)}` };
  state.customRules.set(shopId, [...(state.customRules.get(shopId) ?? []), created]);
  persist();
  return created;
}

export function updatePricingRule(shopId: string, ruleId: string, patch: Partial<PricingRule>): void {
  const list = state.customRules.get(shopId) ?? [];
  const idx = list.findIndex((r) => r.id === ruleId);
  if (idx >= 0) {
    list[idx] = { ...list[idx], ...patch, id: ruleId };
    state.customRules.set(shopId, [...list]);
    persist();
    return;
  }
  // Editing a seed rule: shadow it with a custom copy and hide the original.
  const seed = shopById(shopId)?.pricingRules.find((r) => r.id === ruleId);
  if (!seed) throw new Error('not_found');
  state.deletedRules.add(ruleId);
  state.customRules.set(shopId, [...list, { ...seed, ...patch, id: `${ruleId}-edited` }]);
  persist();
}

export function deletePricingRule(shopId: string, ruleId: string): void {
  const list = state.customRules.get(shopId) ?? [];
  if (list.some((r) => r.id === ruleId)) {
    state.customRules.set(shopId, list.filter((r) => r.id !== ruleId));
  } else {
    state.deletedRules.add(ruleId);
  }
  persist();
}

export function isRuleEnabled(ruleId: string): boolean {
  return !state.ruleDisabled.has(ruleId);
}

// ---------------------------------------------------------------------------
// deterministic walk-in noise, so calendars look alive
// ---------------------------------------------------------------------------

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const seedBusyCache = new Map<string, { v: number; val: Interval[] }>();

/** Pseudo walk-ins blocking parts of each staff member's day. */
export function seedBusy(staffId: string, isoDate: string, windows: Interval[]): Interval[] {
  const key = `${staffId}:${isoDate}:${windows.map((w) => `${w.start}-${w.end}`).join(',')}`;
  const hit = seedBusyCache.get(key);
  if (hit && hit.v === stateVersion) return hit.val;
  const val = seedBusyUncached(staffId, isoDate, windows);
  seedBusyCache.set(key, { v: stateVersion, val });
  return val;
}

function seedBusyUncached(staffId: string, isoDate: string, windows: Interval[]): Interval[] {
  const rand = mulberry32(hash(`${staffId}:${isoDate}`));
  const busy: Interval[] = [];
  for (const w of windows) {
    const spanMin = (w.end - w.start) / MIN;
    const blocks = Math.min(2 + Math.floor(rand() * 3), Math.floor(spanMin / 120));
    for (let i = 0; i < blocks; i++) {
      const durMin = 30 + Math.floor(rand() * 4) * 15; // 30–75 min
      const latest = spanMin - durMin;
      if (latest <= 0) continue;
      const startMin = Math.floor((rand() * latest) / 15) * 15;
      busy.push({ start: w.start + startMin * MIN, end: w.start + (startMin + durMin) * MIN });
    }
  }
  return mergeIntervals(busy);
}

// ---------------------------------------------------------------------------
// live occupancy
// ---------------------------------------------------------------------------

const BLOCKING: BookingStatus[] = ['hold', 'pending_payment', 'confirmed', 'completed'];

function bookingBlocks(b: Booking, now: number): boolean {
  if (!BLOCKING.includes(b.status)) return false;
  if ((b.status === 'hold' || b.status === 'pending_payment') && b.holdExpiresAt && b.holdExpiresAt < now) {
    return false; // hold expired → seat released, lazily
  }
  return true;
}

function liveBusy(staffId: string, day: Interval, now: number, excludeBookingId?: string): Interval[] {
  const out: Interval[] = [];
  for (const b of state.bookings.values()) {
    if (b.staffId !== staffId || b.id === excludeBookingId) continue;
    if (!bookingBlocks(b, now)) continue;
    for (const r of b.staffRanges) if (overlaps(r, day)) out.push(r);
  }
  return out;
}

function staffWindows(shop: SeedShop, staffId: string, isoDate: string): Interval[] {
  const staff = effectiveStaff(shop.id).find((s) => s.id === staffId);
  if (!staff) return [];
  if (isShopClosed(shop.id, isoDate)) return []; // whole shop shut that day
  if (isAbsent(staffId, isoDate)) return []; // on holiday / sick / training
  const start = dayStart(isoDate);
  const dow = isoDow(start + 12 * 60 * MIN);
  return (staff.shifts[dow] ?? []).map((w) => ({
    start: atMinute(isoDate, w.startMin),
    end: w.endMin >= 24 * 60 ? dayStart(addDays(isoDate, 1)) : atMinute(isoDate, w.endMin),
  }));
}

function staffDayOf(
  shop: SeedShop,
  staffId: string,
  isoDate: string,
  now: number,
  excludeBookingId?: string,
): StaffDay {
  const working = staffWindows(shop, staffId, isoDate);
  const dayInterval: Interval = { start: dayStart(isoDate), end: dayStart(addDays(isoDate, 1)) };
  return {
    staffId,
    working,
    busy: [...seedBusy(staffId, isoDate, working), ...liveBusy(staffId, dayInterval, now, excludeBookingId)],
  };
}

const occupancyCache = new Map<string, { v: number; val: number }>();

/**
 * 0–100: how much of the shop's working time that day is already taken.
 * Cached per shop-day (and per minute, since expired holds free seats over
 * time): the pricing engine asks for it once per slot, and computing it walks
 * every stylist's whole day.
 */
function occupancyPct(shop: SeedShop, isoDate: string, now: number): number {
  const key = `${shop.id}:${isoDate}:${Math.floor(now / 60_000)}`;
  const hit = occupancyCache.get(key);
  if (hit && hit.v === stateVersion) return hit.val;
  const val = occupancyPctUncached(shop, isoDate, now);
  occupancyCache.set(key, { v: stateVersion, val });
  return val;
}

function occupancyPctUncached(shop: SeedShop, isoDate: string, now: number): number {
  let work = 0;
  let busy = 0;
  for (const st of effectiveStaff(shop.id)) {
    const day = staffDayOf(shop, st.id, isoDate, now);
    for (const w of day.working) work += w.end - w.start;
    for (const b of mergeIntervals(day.busy)) busy += b.end - b.start;
  }
  return work === 0 ? 0 : Math.min(Math.round((busy / work) * 100), 100);
}

// ---------------------------------------------------------------------------
// customer history (drives new-customer + anti-gouging rules)
// ---------------------------------------------------------------------------

function isNewCustomer(deviceId: string): boolean {
  for (const b of state.bookings.values()) {
    if (b.deviceId === deviceId && ['confirmed', 'completed'].includes(b.status)) return false;
  }
  return true;
}

function isRepeatOfService(deviceId: string, shopId: string, serviceIds: string[], now: number): boolean {
  const cutoff = now - 90 * 24 * 60 * MIN;
  for (const b of state.bookings.values()) {
    if (b.deviceId !== deviceId || b.shopId !== shopId) continue;
    if (!['confirmed', 'completed'].includes(b.status)) continue;
    if (b.createdAt < cutoff) continue;
    if (b.serviceIds.some((s) => serviceIds.includes(s))) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// pricing
// ---------------------------------------------------------------------------

export interface SlotQuote {
  subtotalCents: number;
  baseCents: number;
  applied: Array<{ name: string; deltaCents: number }>;
}

// --- quiet-time discount: a flat percent off in the two emptiest day-parts --

export const QUIET_DISCOUNT_MAX_PCT = 50;

export function quietDiscountOf(shopId: string): number {
  return state.quietDiscounts.get(shopId) ?? 0;
}

export function setQuietDiscount(shopId: string, pct: number): void {
  if (!Number.isInteger(pct) || pct < 0 || pct > QUIET_DISCOUNT_MAX_PCT) throw new Error('bad_percent');
  if (pct > 0) state.quietDiscounts.set(shopId, pct);
  else state.quietDiscounts.delete(shopId);
  persist();
}

/** A product on the shelf, priced for the till. */
export interface RetailItem {
  id: string;
  name: string;
  priceCents: number;
  /** links to the back-bar stock item, so selling one takes it off the shelf */
  stockItemId?: string;
}

export const BUNDLE_MAX_PCT = 30;

/** Two-or-more services in one visit → this percent off the basket. */
export function setBundleDiscount(shopId: string, pct: number): void {
  if (!Number.isInteger(pct) || pct < 0 || pct > BUNDLE_MAX_PCT) throw new Error('bad_percent');
  if (pct > 0) state.bundleDiscounts.set(shopId, pct);
  else state.bundleDiscounts.delete(shopId);
  persist();
}

export function bundleDiscountOf(shopId: string): number {
  return state.bundleDiscounts.get(shopId) ?? 0;
}

// --- consent, arrival instructions, retail shelf (shop-owned settings) ------

/**
 * Why people call off, counted. One reason is an anecdote; "childcare, every
 * Tuesday morning" is a roster decision.
 */
export function cancelReasonStats(
  shopId: string,
  days = 90,
): Array<{ reason: CancelReason; n: number }> {
  const since = Date.now() - days * 864e5;
  const counts = new Map<CancelReason, number>();
  for (const b of state.bookings.values()) {
    if (b.shopId !== shopId || !b.cancelReason) continue;
    if (b.startsAt < since) continue;
    counts.set(b.cancelReason, (counts.get(b.cancelReason) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([reason, n]) => ({ reason, n }))
    .sort((a, b) => b.n - a.n);
}

// --- paying at the salon ----------------------------------------------------

/**
 * Most salons are happy to be paid at the chair, in cash or on the terminal,
 * so the door is open unless a shop closes it. A shop that takes a deposit
 * still takes it online — that is what the deposit is for.
 */
export function payAtSalonOf(shopId: string): boolean {
  return state.payAtSalon.get(shopId) ?? true;
}

export function setPayAtSalon(shopId: string, on: boolean): void {
  state.payAtSalon.set(shopId, Boolean(on));
  persist();
}

/**
 * What a guest pays now when they pay now: the deposit if the shop asks for
 * one, otherwise the whole bill. One place, so the checkout screen, the Stripe
 * session and the engine cannot disagree about the amount.
 *
 * Settling at the counter is not a smaller number here, it is a different
 * route entirely — `confirmBooking` with `at_salon` — and that route never
 * reaches a processor.
 */
export function dueOnlineCents(b: Booking): number {
  return b.quote.depositCents > 0 ? b.quote.depositCents : b.quote.totalCents;
}

/**
 * Give a held seat more time to actually get paid for. Only ever lengthens
 * the hold — never shortens one, and never touches a booking that has
 * already moved past hold/pending_payment. Opening a real Checkout Session
 * needs this: Stripe's own minimum session lifetime is 30 minutes, longer
 * than this app's 8-minute seat hold, so without extending it a slow-but-
 * legitimate payer (3-D Secure, a wallet picker, a slow connection) can have
 * Stripe successfully capture a charge for a seat the engine already
 * released back to availability.
 */
export function extendHold(bookingId: string, untilMs: number): void {
  const b = state.bookings.get(bookingId);
  if (!b || !['hold', 'pending_payment'].includes(b.status)) return;
  if (!b.holdExpiresAt || untilMs > b.holdExpiresAt) b.holdExpiresAt = untilMs;
  persist();
}

/**
 * Remember that a real processor took real money for this booking. Recorded
 * against the booking rather than a side table so a refund never has to guess
 * which charge it is reversing. Idempotent per Checkout Session: settle() can
 * legitimately run twice for the same session (the return-page GET racing the
 * webhook, or Stripe retrying a webhook delivery), and a booking's total can
 * change in between (a shelf item sold onto an already-confirmed visit) — a
 * second call for the SAME session must not overwrite the amount actually
 * charged with whatever the total happens to be now. A different session
 * (a fresh payment attempt) still updates the record, which is correct.
 */
export function recordStripeCharge(
  bookingId: string,
  charge: { sessionId: string; paymentIntentId: string; chargedCents: number },
): Booking {
  const b = state.bookings.get(bookingId);
  if (!b) throw new Error('not_found');
  if (b.stripe?.sessionId === charge.sessionId) return b;
  b.stripe = { ...charge, refundedCents: b.stripe?.refundedCents ?? 0 };
  persist();
  return b;
}

/**
 * How much of a booking's refund is Stripe's to give back. Our books may owe
 * more than the processor ever took — a gift card or loyalty points paid part
 * of the bill, and that part is ours to return, not Stripe's — so the amount
 * is clamped to what actually went through the card and has not already come
 * back.
 */
export function stripeRefundableCents(bookingId: string): number {
  const b = state.bookings.get(bookingId);
  if (!b || !b.stripe) return 0;
  const owed = b.refundedCents ?? 0;
  const already = b.stripe.refundedCents;
  return Math.max(0, Math.min(owed - already, b.stripe.chargedCents - already));
}

/** Book a refund that Stripe has confirmed, so it is never sent twice. */
export function markStripeRefunded(bookingId: string, cents: number): void {
  const b = state.bookings.get(bookingId);
  if (!b || !b.stripe) return;
  b.stripe.refundedCents = Math.min(b.stripe.chargedCents, b.stripe.refundedCents + Math.max(0, cents));
  persist();
}

/**
 * The other half of markStripeRefunded — releases a reservation that turned
 * out not to happen. The caller reserves the amount synchronously before
 * asking Stripe to actually send it (so two requests racing on the same
 * booking cannot both read "nothing reserved yet" and each book a real
 * refund on top of the other); if the Stripe call then fails, the
 * reservation must come back off, or the local ledger would believe money
 * was returned that never left.
 */
export function unmarkStripeRefunded(bookingId: string, cents: number): void {
  const b = state.bookings.get(bookingId);
  if (!b || !b.stripe) return;
  b.stripe.refundedCents = Math.max(0, b.stripe.refundedCents - Math.max(0, cents));
  persist();
}

export const CONSENT_MAX = 600;

/** The wording a flagged treatment (colour, needle work) must have signed. */
export function setConsentText(shopId: string, text: string): void {
  const clean = text.trim().slice(0, CONSENT_MAX);
  if (clean) state.consentTexts.set(shopId, clean);
  else state.consentTexts.delete(shopId);
  persist();
}

export function consentTextOf(shopId: string): string {
  return state.consentTexts.get(shopId) ?? '';
}

/**
 * Does this basket need a signature? Only when the shop wrote a consent AND
 * the treatment is one the law and the skin care about.
 */
export function consentRequired(shopId: string, serviceIds: string[]): string {
  if (!consentTextOf(shopId)) return '';
  const menu = new Map(effectiveServices(shopId).map((s) => [s.id, s]));
  const flagged = serviceIds.some((id) => {
    const s = menu.get(id);
    return Boolean(s?.requiresPatchTest || s?.adultsOnly);
  });
  return flagged ? consentTextOf(shopId) : '';
}

export const ARRIVAL_MAX = 300;

/**
 * "Second courtyard, first floor, ring at Nowak." Shown to people who hold a
 * confirmed booking — not on the public page, because a door code is not
 * something a marketplace should publish.
 */
export function setArrivalNote(shopId: string, note: string): void {
  const clean = note.trim().slice(0, ARRIVAL_MAX);
  if (clean) state.arrivalNotes.set(shopId, clean);
  else state.arrivalNotes.delete(shopId);
  persist();
}

/** The note, but only for a device that actually holds a live booking. */
export function arrivalNoteFor(shopId: string, deviceId: string): string {
  const note = state.arrivalNotes.get(shopId) ?? '';
  if (!note) return '';
  const now = Date.now();
  for (const b of state.bookings.values()) {
    if (b.shopId !== shopId || b.deviceId !== deviceId) continue;
    if (b.status === 'confirmed' && b.endsAt > now - 36e5) return note;
  }
  return '';
}

/** The owner always sees their own wording, booking or not. */
export function arrivalNoteOf(shopId: string): string {
  return state.arrivalNotes.get(shopId) ?? '';
}

export function retailItems(shopId: string): RetailItem[] {
  return state.retailItems.get(shopId) ?? [];
}

export function saveRetailItem(
  shopId: string,
  item: { id?: string; name: string; priceCents: number; stockItemId?: string },
): RetailItem {
  const name = item.name.trim().slice(0, 60);
  if (!name) throw new Error('bad_name');
  if (!Number.isInteger(item.priceCents) || item.priceCents <= 0 || item.priceCents > 50000) {
    throw new Error('bad_price');
  }
  const list = [...retailItems(shopId)];
  const saved: RetailItem = {
    id: item.id || `rt-${state.seq++}`,
    name,
    priceCents: item.priceCents,
    stockItemId: item.stockItemId || undefined,
  };
  const at = list.findIndex((r) => r.id === saved.id);
  if (at >= 0) list[at] = saved;
  else list.push(saved);
  state.retailItems.set(shopId, list);
  persist();
  return saved;
}

export function deleteRetailItem(shopId: string, itemId: string): void {
  state.retailItems.set(shopId, retailItems(shopId).filter((r) => r.id !== itemId));
  persist();
}

/** Germany's standard rate, in basis points — goods, not services. */
const RETAIL_VAT_BPS = 1900;

/** The tax inside a gross price, the same way createHold works it out. */
function vatOfGross(cents: number): number {
  return Math.round((cents * RETAIL_VAT_BPS) / (10_000 + RETAIL_VAT_BPS));
}

/** What a visit's shelf products came to — never part of a cancellation fee. */
function retailCentsOf(b: Booking): number {
  return (b.retail ?? []).reduce((n, l) => n + l.priceCents * l.qty, 0);
}

/**
 * Sell shelf products with a visit. Priced at the till, added to the booking's
 * total, and taken off the back-bar count when the item is linked — the shelf
 * should not need a second, manual correction.
 */
export function addRetail(shopId: string, bookingId: string, itemId: string, qty = 1): Booking {
  const b = state.bookings.get(bookingId);
  if (!b || b.shopId !== shopId) throw new Error('not_found');
  if (!['confirmed', 'completed'].includes(b.status)) throw new Error('not_sellable');
  if (!Number.isInteger(qty) || qty < 1 || qty > 10) throw new Error('bad_qty');
  const item = retailItems(shopId).find((r) => r.id === itemId);
  if (!item) throw new Error('not_found');
  const line = { itemId: item.id, name: item.name, priceCents: item.priceCents, qty };
  b.retail = [...(b.retail ?? []), line];
  const cents = item.priceCents * qty;
  b.quote = {
    ...b.quote,
    totalCents: b.quote.totalCents + cents,
    // Goods carry VAT like everything else. Leaving vatCents at the figure
    // frozen in createHold printed a receipt claiming the shampoo was
    // tax-free and handed the shop a Tagesabschluss that was short by it.
    vatCents: b.quote.vatCents + vatOfGross(cents),
    breakdown: [...b.quote.breakdown, { label: `🧴 ${item.name}${qty > 1 ? ` ×${qty}` : ''}`, cents }],
  };
  // a product sold is a product gone from the shelf
  if (item.stockItemId) {
    try {
      adjustStock(shopId, item.stockItemId, -qty);
    } catch {
      // the shelf entry was deleted — the sale still stands
    }
  }
  persist();
  return b;
}

export function removeRetail(shopId: string, bookingId: string, index: number): Booking {
  const b = state.bookings.get(bookingId);
  if (!b || b.shopId !== shopId) throw new Error('not_found');
  // Same gate as the sale: a line can only be taken back off a visit that is
  // still on the floor or has just finished.
  if (!['confirmed', 'completed'].includes(b.status)) throw new Error('not_sellable');
  const line = (b.retail ?? [])[index];
  if (!line) throw new Error('not_found');
  b.retail = (b.retail ?? []).filter((_, i) => i !== index);
  const cents = line.priceCents * line.qty;
  const label = `🧴 ${line.name}${line.qty > 1 ? ` ×${line.qty}` : ''}`;
  const at = b.quote.breakdown.findIndex((l) => l.label === label && l.cents === cents);
  b.quote = {
    ...b.quote,
    totalCents: Math.max(0, b.quote.totalCents - cents),
    vatCents: Math.max(0, b.quote.vatCents - vatOfGross(cents)),
    breakdown: at >= 0 ? b.quote.breakdown.filter((_, i) => i !== at) : b.quote.breakdown,
  };
  // A finished visit was already marked paid in full at the old total, so
  // scanning the wrong bottle and undoing it left the guest recorded as having
  // overpaid with no refund line anywhere. Give the money back properly.
  if (b.paidCents > b.quote.totalCents) {
    const back = b.paidCents - b.quote.totalCents;
    b.paidCents -= back;
    b.refundedCents = (b.refundedCents ?? 0) + back;
  }
  const item = retailItems(shopId).find((r) => r.id === line.itemId);
  if (item?.stockItemId) {
    try {
      adjustStock(shopId, item.stockItemId, line.qty);
    } catch {
      // ignore — the shelf entry is gone
    }
  }
  persist();
  return b;
}

/**
 * The two emptiest open day-parts, as `${dow}:${part}` keys. Memoised because
 * priceBasket consults this once per slot and quietWindows walks every booking.
 */
const quietPartsOf = memoByShop(
  (shopId: string): Set<string> => new Set(quietWindows(shopId).slice(0, 2).map((w) => `${w.dow}:${w.part}`)),
);

function priceBasket(
  shop: SeedShop,
  services: SeedService[],
  slotStart: number,
  now: number,
  deviceId: string,
  staffTier: string,
): SlotQuote {
  const rules = activeRules(shop);
  const ctxShared = {
    slotStart,
    now,
    occupancyPct: occupancyPct(shop, isoDateOf(slotStart), now),
    dow: isoDow(slotStart),
    minuteOfDay: minuteOfDay(slotStart),
    isoDate: isoDateOf(slotStart),
    staffTier,
    isNewCustomer: isNewCustomer(deviceId),
    isRepeatOfSameServiceWithin90d: isRepeatOfService(
      deviceId,
      shop.id,
      services.map((s) => s.id),
      now,
    ),
  };

  let subtotal = 0;
  let base = 0;
  const applied: Array<{ name: string; deltaCents: number }> = [];
  for (const svc of services) {
    base += svc.basePriceCents;
    if (!svc.dynamicPricing || rules.length === 0) {
      subtotal += svc.basePriceCents;
      continue;
    }
    const ctx: PriceContext = { ...ctxShared, basePriceCents: svc.basePriceCents };
    const r = evaluatePrice(rules, ctx);
    subtotal += r.finalPriceCents;
    for (const a of r.applied) applied.push({ name: a.name, deltaCents: a.deltaCents });
  }

  // Quiet-time discount: only when the shop turned it on, and only in its two
  // historically emptiest day-parts. Applied after the rules so the badge
  // shows what the shop's own setting contributed.
  const quietPct = state.quietDiscounts.get(shop.id) ?? 0;
  if (quietPct > 0 && subtotal > 0) {
    const minute = minuteOfDay(slotStart);
    const part = minute < 12 * 60 ? 'morning' : minute < 17 * 60 ? 'afternoon' : 'evening';
    if (quietPartsOf(shop.id).has(`${isoDow(slotStart)}:${part}`)) {
      const delta = -Math.round((subtotal * quietPct) / 100);
      if (delta !== 0) {
        subtotal += delta;
        applied.push({ name: `Quiet time −${quietPct}%`, deltaCents: delta });
      }
    }
  }
  return { subtotalCents: subtotal, baseCents: base, applied };
}

// ---------------------------------------------------------------------------
// availability
// ---------------------------------------------------------------------------

export interface ApiSlot {
  start: number;
  end: number;
  staffIds: string[];
  suggestedStaffId: string;
  priceCents: number;
  basePriceCents: number;
  appliedNames: string[];
  /**
   * How many more seats the tracked bottleneck (basin / colour station) can
   * take in this window. Absent when the shop tracks no resource for these
   * services — group flows read this to hide times a party cannot fit.
   */
  resourceRoom?: number;
}

/**
 * Raw slot projection — no pricing. The discovery feed only needs to know
 * *when* the next free slot is, and pricing every slot of every shop to answer
 * that dominated the cold feed (seconds). Pricing stays in `availability()`,
 * which the booking UI uses.
 */
function projectSlots(
  shopId: string,
  serviceIds: string[],
  isoDate: string,
  staffId?: string | null,
): { slots: Array<{ start: number; end: number; staffIds: string[]; suggestedStaffId: string }>; timing: ServiceTiming } {
  const shop = shopById(shopId);
  if (!shop) throw new Error('shop_not_found');
  const services = serviceIds
    .map((id) => serviceOf(shop, id))
    .filter((s): s is SeedService => Boolean(s));
  if (services.length === 0) throw new Error('service_not_found');

  const now = Date.now();
  const timing = aggregate(services);
  const team = effectiveStaff(shopId);
  const staffPool = staffId ? team.filter((s) => s.id === staffId) : team;

  const loadByStaff: Record<string, number> = {};
  const perStaff = staffPool.flatMap((st) => {
    const day = staffDayOf(shop, st.id, isoDate, now);
    loadByStaff[st.id] = day.busy.length;
    return slotsForStaff(day, timing, shop.rules, now);
  });

  return { slots: aggregateSlots(perStaff, loadByStaff), timing };
}

export function availability(
  shopId: string,
  serviceIds: string[],
  isoDate: string,
  deviceId: string,
  staffId?: string | null,
  opts: { backfill?: boolean } = {},
): { slots: ApiSlot[]; timing: ServiceTiming } {
  const shop = shopById(shopId);
  if (!shop) throw new Error('shop_not_found');
  const services = serviceIds
    .map((id) => serviceOf(shop, id))
    .filter((s): s is SeedService => Boolean(s));
  if (services.length === 0) throw new Error('service_not_found');

  const now = Date.now();
  /**
   * Slot projection refuses anything before `now + lead`, which is right for a
   * customer — you cannot book the past — and wrong for the shop. A salon has
   * to record the walk-in who came in at eleven this morning, and to backfill
   * yesterday when the till was too busy. Backfill therefore projects the day
   * as if the clock stood at its opening minute, which reopens that day's
   * rostered times. Everything protective is untouched: `staffDayOf` still runs
   * on the real clock, so live holds expire correctly, and the busy-overlap
   * check still refuses a time somebody already occupies. Backfilling cannot
   * double-book.
   */
  const projectFrom = opts.backfill ? Math.min(now, dayStart(isoDate)) : now;
  const timing = aggregate(services);
  const team = effectiveStaff(shopId);
  const staffPool = staffId ? team.filter((s) => s.id === staffId) : team;

  const loadByStaff: Record<string, number> = {};
  const perStaff = staffPool.flatMap((st) => {
    const day = staffDayOf(shop, st.id, isoDate, now);
    loadByStaff[st.id] = day.busy.length;
    return slotsForStaff(day, timing, shop.rules, projectFrom);
  });

  const slots = aggregateSlots(perStaff, loadByStaff)
    // A slot the basin count cannot serve is not a slot — filtering here keeps
    // the 409 in createHold a race-only path instead of a routine surprise.
    .map((s) => ({ s, room: resourceRoom(shopId, services, s.start, s.start + timing.durationMin * MIN) }))
    .filter(({ room }) => room >= 1)
    .map(({ s, room }) => {
      const tier = effectiveStaff(shopId).find((st) => st.id === s.suggestedStaffId)?.tier ?? 'stylist';
      const q = priceBasket(shop, services, s.start, now, deviceId, tier);
      return {
        ...s,
        priceCents: q.subtotalCents,
        basePriceCents: q.baseCents,
        appliedNames: q.applied.filter((a) => a.deltaCents !== 0).map((a) => a.name),
        resourceRoom: Number.isFinite(room) ? room : undefined,
      };
    });

  return { slots, timing };
}

export interface Opening {
  iso: string;
  start: number;
  end: number;
  priceCents: number;
  staffId: string;
}

/**
 * The next few genuinely bookable times, for the shop's own page.
 *
 * Deliberately not "the next N slots": a shop with an empty Tuesday would
 * answer 14:00, 14:15, 14:30 … which tells a customer nothing they can choose
 * between. Spreading the picks across the day and across days answers the
 * question people actually have — *can I get in tonight, and if not, when?*
 */
export function nextOpenings(
  shopId: string,
  serviceIds: string[],
  deviceId: string,
  opts: { limit?: number; horizonDays?: number; perDay?: number; spreadMin?: number } = {},
): Opening[] {
  const { limit = 6, horizonDays = 14, perDay = 2, spreadMin = 180 } = opts;
  const now = Date.now();
  const out: Opening[] = [];

  for (let d = 0; d < horizonDays && out.length < limit; d++) {
    const iso = addDays(isoDateOf(now), d);
    let slots: ApiSlot[];
    try {
      slots = availability(shopId, serviceIds, iso, deviceId).slots;
    } catch {
      return out; // service archived mid-flight — better a short list than none
    }

    let takenToday = 0;
    let lastStart = -Infinity;
    for (const s of slots) {
      if (takenToday >= perDay || out.length >= limit) break;
      if (s.start <= now || s.start - lastStart < spreadMin * MIN) continue;
      out.push({ iso, start: s.start, end: s.end, priceCents: s.priceCents, staffId: s.suggestedStaffId });
      lastStart = s.start;
      takenToday += 1;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// discovery helpers — everything below is derived, nothing is stored
// ---------------------------------------------------------------------------

export interface SaverSlot {
  iso: string;
  start: number;
  end: number;
  priceCents: number;
  staffId: string;
}

/**
 * The cheapest bookable times over the next week, for the "I'm flexible"
 * toggle. At most two per day so the list answers "when is it cheap?" rather
 * than listing one empty Tuesday five times.
 */
export function cheapestSlots(
  shopId: string,
  serviceIds: string[],
  deviceId: string,
  days = 7,
): SaverSlot[] {
  const now = Date.now();
  const all: SaverSlot[] = [];
  for (let d = 0; d < days; d++) {
    const iso = addDays(isoDateOf(now), d);
    let slots: ApiSlot[];
    try {
      slots = availability(shopId, serviceIds, iso, deviceId).slots;
    } catch {
      break; // service archived mid-flight
    }
    for (const s of slots) {
      if (s.start <= now) continue;
      all.push({ iso, start: s.start, end: s.end, priceCents: s.priceCents, staffId: s.suggestedStaffId });
    }
  }
  all.sort((a, b) => a.priceCents - b.priceCents || a.start - b.start);
  const perDay = new Map<string, number>();
  const picked: SaverSlot[] = [];
  for (const s of all) {
    const n = perDay.get(s.iso) ?? 0;
    if (n >= 2) continue;
    perDay.set(s.iso, n + 1);
    picked.push(s);
    if (picked.length >= 5) break;
  }
  return picked;
}

/**
 * Services people actually book alongside this basket, from the shop's own
 * completed history. Below five co-bookings there is no percentage worth
 * advertising, so the answer is empty rather than noisy.
 */
export function suggestedAddOns(
  shopId: string,
  serviceIds: string[],
): Array<{ service: SeedService; attachPct: number }> {
  if (serviceIds.length === 0) return [];
  const basket = new Set(serviceIds);
  const counts = new Map<string, number>();
  let withBasket = 0;
  for (const b of state.bookings.values()) {
    if (b.shopId !== shopId || b.status !== 'completed') continue;
    if (!b.serviceIds.some((id) => basket.has(id))) continue;
    withBasket += 1;
    for (const id of b.serviceIds) if (!basket.has(id)) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  if (withBasket < 5) return [];
  const menu = new Map(effectiveServices(shopId).map((s) => [s.id, s]));
  return [...counts.entries()]
    .filter(([id]) => menu.has(id))
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([id, n]) => ({ service: menu.get(id)!, attachPct: Math.round((n / withBasket) * 100) }))
    .filter((x) => x.attachPct >= 10);
}

export interface StaffInsight {
  /** completed bookings containing a basket service — leader gets the badge */
  mostBooked: boolean;
  /** share of this stylist's customers who came back to them (≥5 customers) */
  rebookPct: number | null;
  /** first free slot today or tomorrow with this stylist, if any */
  nextFree: { iso: string; start: number } | null;
}

/** What the staff picker can honestly say about each stylist. */
export function staffInsights(
  shopId: string,
  serviceIds: string[],
  deviceId: string,
): Record<string, StaffInsight> {
  const team = effectiveStaff(shopId);
  const bookedCount = new Map<string, number>();
  const customersByStaff = new Map<string, Map<string, number>>();
  const basket = new Set(serviceIds);
  for (const b of state.bookings.values()) {
    if (b.shopId !== shopId || b.status !== 'completed') continue;
    if (b.serviceIds.some((id) => basket.has(id))) {
      bookedCount.set(b.staffId, (bookedCount.get(b.staffId) ?? 0) + 1);
    }
    const per = customersByStaff.get(b.staffId) ?? new Map<string, number>();
    const key = customerKeyOf(b);
    per.set(key, (per.get(key) ?? 0) + 1);
    customersByStaff.set(b.staffId, per);
  }
  const leader = [...bookedCount.entries()].sort((a, b) => b[1] - a[1])[0];
  const now = Date.now();
  const out: Record<string, StaffInsight> = {};
  for (const st of team) {
    const per = customersByStaff.get(st.id);
    let rebookPct: number | null = null;
    if (per && per.size >= 5) {
      const repeats = [...per.values()].filter((n) => n >= 2).length;
      rebookPct = Math.round((repeats / per.size) * 100);
    }
    let nextFree: { iso: string; start: number } | null = null;
    for (let d = 0; d < 2 && !nextFree; d++) {
      const iso = addDays(isoDateOf(now), d);
      try {
        const first = availability(shopId, serviceIds, iso, deviceId, st.id).slots.find((s) => s.start > now);
        if (first) nextFree = { iso, start: first.start };
      } catch {
        break;
      }
    }
    out[st.id] = {
      mostBooked: Boolean(leader && leader[0] === st.id && leader[1] >= 3),
      rebookPct,
      nextFree,
    };
  }
  return out;
}

export interface NearbyAlternative {
  shopId: string;
  slug: string;
  shopName: string;
  emoji: string;
  district: string;
  serviceId: string;
  serviceName: { en: string; de: string };
  start: number;
  priceCents: number;
}

/**
 * When the chosen day is fully booked: comparable services at other shops
 * that still have a seat that day — same district first, best-rated next.
 */
export function alternativesFor(
  shopId: string,
  serviceIds: string[],
  isoDate: string,
  deviceId: string,
): NearbyAlternative[] {
  const here = shopById(shopId);
  const wanted = effectiveServices(shopId).find((s) => s.id === serviceIds[0]);
  if (!here || !wanted) return [];
  const now = Date.now();
  const out: Array<NearbyAlternative & { sameDistrict: boolean; rating: number }> = [];
  for (const shop of allShops()) {
    if (shop.id === shopId) continue;
    const menu = effectiveServices(shop.id);
    const match =
      menu.find((s) => s.name.en.toLowerCase() === wanted.name.en.toLowerCase()) ??
      menu
        .filter((s) => s.categoryId === wanted.categoryId)
        .sort((a, b) => Math.abs(a.basePriceCents - wanted.basePriceCents) - Math.abs(b.basePriceCents - wanted.basePriceCents))[0];
    if (!match) continue;
    let first: ApiSlot | undefined;
    try {
      first = availability(shop.id, [match.id], isoDate, deviceId).slots.find((s) => s.start > now);
    } catch {
      continue;
    }
    if (!first) continue;
    out.push({
      shopId: shop.id,
      slug: shop.slug,
      shopName: shop.name,
      emoji: shop.emoji,
      district: shop.district,
      serviceId: match.id,
      serviceName: match.name,
      start: first.start,
      priceCents: first.priceCents,
      sameDistrict: shop.district === here.district,
      rating: shopTrust(shop.id).avgRating ?? 0,
    });
  }
  return out
    .sort((a, b) => Number(b.sameDistrict) - Number(a.sameDistrict) || b.rating - a.rating)
    .slice(0, 3)
    .map(({ sameDistrict: _s, rating: _r, ...rest }) => rest);
}

const firstSlotCache = new Map<string, { v: number; val: number | null }>();

/** The discovery feed asks this for every shop; cache it per minute. */
function minutesToFirstSlot(shop: SeedShop, now: number): number | null {
  const key = `${shop.id}:${Math.floor(now / 60_000)}`;
  const hit = firstSlotCache.get(key);
  if (hit && hit.v === stateVersion) return hit.val;
  const val = minutesToFirstSlotUncached(shop, now);
  firstSlotCache.set(key, { v: stateVersion, val });
  return val;
}

function minutesToFirstSlotUncached(shop: SeedShop, now: number): number | null {
  const svc = shop.services.find((s) => s.popular) ?? shop.services[0];
  for (let d = 0; d < 7; d++) {
    const iso = addDays(todayIso(), d);
    const { slots } = projectSlots(shop.id, [svc.id], iso);
    const first = slots.find((s) => s.start > now);
    if (first) return Math.round((first.start - now) / MIN);
  }
  return null;
}

// ---------------------------------------------------------------------------
// discovery feed
// ---------------------------------------------------------------------------

function haversineM(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6371000;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((a.lat * Math.PI) / 180) * Math.cos((b.lat * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(s)));
}

export interface FeedQuery {
  category?: string;
  search?: string;
  maxTravelM?: number;
  budgetCents?: number;
  wantsSoon?: boolean;
  personalisationConsent?: boolean;
  locale?: string;
  /** search origin — a resolved address/postal code or browser GPS; defaults to the demo location */
  lat?: number;
  lng?: number;
  minRating?: number;
  /** only places built for children (play corner, patient staff) */
  kidsFriendly?: boolean;
  /** only shops whose doors are open at this moment */
  openNow?: boolean;
  sortBy?: 'match' | 'distance' | 'price' | 'rating';
}

export interface FeedCard {
  shopId: string;
  slug: string;
  name: string;
  category: string;
  district: string;
  /** Where it is — the map view places pins from these. */
  lat: number;
  lng: number;
  emoji: string;
  gradient: [string, string];
  tagline: { en: string; de: string };
  ratingAvg: number;
  ratingCount: number;
  priceFromCents: number;
  distanceM: number;
  isNew: boolean;
  isMobile: boolean;
  kidsFriendly: boolean;
  premium: boolean;
  score: number;
  reasons: string[];
  minutesToFirstSlot: number | null;
  languages: string[];
  logoUrl: string | null;
  /** The shop's own cover photo, if it has uploaded one. */
  coverUrl: string | null;
}

/**
 * "from €X" must be a price someone would pay: a free planning call or a €0
 * consultation service must not make the concierge suite the cheapest shop
 * in Berlin (price sort, budget fit, the card's own label).
 */
function priceFromOf(shopId: string): number {
  const priced = effectiveServices(shopId)
    .map((sv) => sv.basePriceCents)
    .filter((c) => c > 0);
  return priced.length ? Math.min(...priced) : 0;
}

export function feed(q: FeedQuery): FeedCard[] {
  const now = Date.now();
  const origin = q.lat !== undefined && q.lng !== undefined ? { lat: q.lat, lng: q.lng } : USER_LOCATION;
  let shops = allShops().filter((s) => !state.pausedShops.has(s.id));
  // "At home" is a property, not a genre: a mobile physio is category
  // 'physio' AND comes to you, so the chip filters on the flag.
  if (q.category === 'mobile') shops = shops.filter((s) => s.isMobile);
  else if (q.category) shops = shops.filter((s) => s.category === q.category);
  if (q.minRating) shops = shops.filter((s) => s.ratingAvg >= q.minRating!);
  // Parents filter for places built for children, not merely tolerant of them.
  if (q.kidsFriendly) shops = shops.filter((s) => s.kidsFriendly);
  // "Open now" from the same rosters and closures the shop page derives.
  if (q.openNow) shops = shops.filter((s) => shopStatus(s.id).open);
  if (q.search) {
    const needle = q.search.toLowerCase();
    shops = shops.filter((s) => {
      const hay = [
        s.name,
        s.district,
        s.address,
        s.tagline.en,
        s.tagline.de,
        ...s.tags,
        ...s.services.flatMap((sv) => [sv.name.en, sv.name.de]),
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(needle);
    });
  }

  const firstSlot = new Map<string, number | null>();
  const candidates: MatchCandidate[] = shops.map((s) => {
    const mins = minutesToFirstSlot(s, now);
    firstSlot.set(s.id, mins);
    return {
      shopId: s.id,
      distanceM: haversineM(origin, { lat: s.lat, lng: s.lng }),
      ratingAvg: s.ratingAvg,
      ratingCount: s.ratingCount,
      priceFromCents: priceFromOf(s.id),
      semanticSimilarity: s.semanticSimilarity,
      tagOverlap: q.category && s.category === q.category ? 1 : 0.3,
      minutesToFirstSlot: mins,
      languagesSpoken: s.languagesSpoken,
      completionRate: 0.97,
      cancellationRate: s.cancellationRate,
      isNew: s.isNew,
      isMobile: s.isMobile,
      chainId: s.chainId,
    };
  });

  const query: MatchQuery = {
    maxTravelM: q.maxTravelM ?? 8000,
    budgetCents: q.budgetCents,
    preferredLanguages: [q.locale?.startsWith('de') ? 'de' : 'en'],
    wantsSoon: q.wantsSoon ?? false,
    personalisationConsent: q.personalisationConsent ?? false,
  };

  const cards = rank(candidates, query, 50).map((m) => {
    const s = shopById(m.shopId)!;
    return {
      shopId: s.id,
      slug: s.slug,
      name: s.name,
      category: s.category,
      district: s.district,
      lat: s.lat,
      lng: s.lng,
      emoji: s.emoji,
      gradient: s.gradient,
      tagline: s.tagline,
      ratingAvg: s.ratingAvg,
      ratingCount: s.ratingCount,
      priceFromCents: priceFromOf(s.id),
      distanceM: haversineM(origin, { lat: s.lat, lng: s.lng }),
      isNew: s.isNew,
      isMobile: s.isMobile,
      kidsFriendly: s.kidsFriendly ?? false,
      premium: s.premium ?? false,
      score: m.score,
      reasons: m.reasons,
      minutesToFirstSlot: firstSlot.get(s.id) ?? null,
      languages: s.languagesSpoken,
      logoUrl: getShopLogo(s.id),
      coverUrl: shopCover(s.id),
    };
  });

  switch (q.sortBy) {
    case 'distance':
      cards.sort((a, b) => a.distanceM - b.distanceM);
      break;
    case 'price':
      cards.sort((a, b) => a.priceFromCents - b.priceFromCents);
      break;
    case 'rating':
      cards.sort((a, b) => b.ratingAvg - a.ratingAvg || b.ratingCount - a.ratingCount);
      break;
    default:
      break; // 'match' — the ranking engine's order
  }
  return cards;
}

// ---------------------------------------------------------------------------
// booking: hold → confirm → cancel
// ---------------------------------------------------------------------------

export class SlotTaken extends Error {
  constructor(readonly alternatives: ApiSlot[]) {
    super('slot_taken');
  }
}
export class HoldExpired extends Error {}

export interface HoldInput {
  shopId: string;
  serviceIds: string[];
  staffId?: string | null;
  startsAt: number;
  deviceId: string;
  guestName: string;
  guestPhone?: string;
  guestEmail?: string;
  guestNote?: string;
  /** A friend's invite code (REF-…): no money, it raises the friend's level */
  referralCode?: string;
  /** 'salon_link' when the guest arrived through the salon's own link or QR code */
  source?: 'salon_link' | 'marketplace';
  voucherCode?: string;
  pointsToSpend?: number;
  /** Spend a stamp-card reward: this visit's services are free. */
  useStampReward?: boolean;
  /** Redeem one use of a prepaid 5er-Karte (single service, must match). */
  usePackageId?: string;
  /** Book as a Prime flexible appointment — see primeWindowsFor(). */
  prime?: boolean;
  /** A saved person on this device the visit is for ("Milo", "Mum"). */
  forPersonId?: string;
  /** The visit is for someone under 16; a guardian must be named. */
  forMinor?: boolean;
  guardianName?: string;
  /**
   * Internal: set on duo/group friend seats. The organizer's standing perks
   * (membership, birthday window) belong to the organizer's seat only — a
   * friend seat shares the deviceId but not the perks.
   */
  skipAutoPerks?: boolean;
  /** Optional context for the chair: what the visit is for. */
  occasion?: Occasion;
  /** Typed name signing the shop's consent, when the treatment needs one. */
  consentName?: string;
  /** The guest agreed to a review request and occasional reminders from this business by email. */
  marketingOk?: boolean;
  /** Internal: a further seat or a repeat visit of a booking that already carries the booking fee. */
  noBookingFee?: boolean;
  idempotencyKey: string;
}

export interface HoldResult {
  bookingId: string;
  reference: string;
  holdExpiresAt: number;
  quote: Booking['quote'];
  clientSecret: string;
  /** set when paying at the salon needs a card as a guarantee: what it may be charged */
  guarantee: GuaranteeFees | null;
  /** StyleNow's booking fee, on top of the quote and always paid online; 0 = none */
  bookingFeeCents: number;
}

export function createHold(input: HoldInput): HoldResult {
  const cached = state.idempotency.get(input.idempotencyKey) as HoldResult | undefined;
  if (cached) return cached;

  const shop = shopById(input.shopId);
  if (!shop) throw new Error('shop_not_found');
  if (state.pausedShops.has(shop.id)) throw new Error('shop_paused');
  const services = input.serviceIds
    .map((id) => serviceOf(shop, id))
    .filter((s): s is SeedService => Boolean(s));
  if (services.length === 0) throw new Error('service_not_found');

  // Chemical services on minors are legally sensitive in Germany — the
  // platform refuses to book them at all rather than leave it to the till.
  if (input.forMinor) {
    if (!input.guardianName?.trim()) throw new Error('guardian_required');
    if (services.some((s) => s.requiresPatchTest)) throw new Error('minor_chemical');
    // Tattoos and piercings are 18+, guardian or not — the law, not a policy.
    if (services.some((s) => s.adultsOnly)) throw new Error('minor_adults_only');
  }

  // The shop's consent wording, signed before the seat is held rather than on
  // a clipboard at the door — the engine refuses the booking without it.
  const consentNeeded = consentRequired(input.shopId, input.serviceIds);
  if (consentNeeded && !input.skipAutoPerks && !input.consentName?.trim()) {
    throw new Error('consent_required');
  }

  const now = Date.now();
  const isoDate = isoDateOf(input.startsAt);
  const timing = aggregate(services);
  // A start in the past can only come from the shop recording something after
  // the fact; project the day the same way here, or resolving the stylist and
  // listing alternatives both come back empty.
  const past = { backfill: input.startsAt < now };

  // Resolve staff: requested, or the least-loaded member free at this time.
  let staffId = input.staffId ?? null;

  if (input.prime) {
    // Prime skips the seat check entirely — it is extra capacity, not a slot.
    // What it must NOT skip: the doors. A Prime booking outside opening hours
    // would be selling flexibility the shop does not have.
    if (input.startsAt <= now) throw new PrimeUnavailable('past');
    const startMin = minuteOfDay(input.startsAt);
    const endMin = startMin + timing.durationMin;
    const inHours = primeWindowsFor(input.shopId, isoDate).some(
      (w) => startMin >= w.startMin && endMin <= w.endMin,
    );
    if (!inHours) throw new PrimeUnavailable('closed');
    // Whoever carries the day gets the squeeze: the rostered member with the
    // fewest bookings, or the customer's preferred stylist if they named one.
    if (!staffId) {
      const dow = isoDow(dayStart(isoDate));
      const rostered = effectiveStaff(input.shopId).filter((st) => (st.shifts[dow] ?? []).length > 0);
      const load = (id: string): number =>
        [...state.bookings.values()].filter(
          (b) => b.staffId === id && isoDateOf(b.startsAt) === isoDate && bookingBlocks(b, now),
        ).length;
      staffId = rostered.sort((a, b) => load(a.id) - load(b.id))[0]?.id ?? null;
      if (!staffId) throw new PrimeUnavailable('closed');
    }
  } else {
    if (!staffId) {
      const { slots } = availability(input.shopId, input.serviceIds, isoDate, input.deviceId, null, past);
      staffId = slots.find((s) => s.start === input.startsAt)?.suggestedStaffId ?? null;
    }

    const conflict = (id: string): boolean => {
      const day = staffDayOf(shop, id, isoDate, now);
      const held = occupancyForBasket(input.startsAt, services, shop.rules);
      const inWindow = day.working.some(
        (w) => input.startsAt >= w.start && input.startsAt + timing.durationMin * MIN <= w.end,
      );
      return !inWindow || held.some((h) => day.busy.some((b) => overlaps(h, b)));
    };

    // The EXCLUDE-constraint stand-in: overlapping seat → 409 with alternatives.
    if (!staffId || conflict(staffId)) {
      const { slots } = availability(input.shopId, input.serviceIds, isoDate, input.deviceId, null, past);
      const alternatives = slots
        .filter((s) => s.start !== input.startsAt)
        .sort((a, b) => Math.abs(a.start - input.startsAt) - Math.abs(b.start - input.startsAt))
        .slice(0, 6)
        .sort((a, b) => a.start - b.start);
      throw new SlotTaken(alternatives);
    }

    // Five stylists but two basins: the chair being free is not enough when
    // the bottleneck resource is already at capacity in that window.
    if (resourceConflict(input.shopId, services, input.startsAt, input.startsAt + timing.durationMin * MIN)) {
      const { slots } = availability(input.shopId, input.serviceIds, isoDate, input.deviceId, null, past);
      throw new SlotTaken(slots.filter((s) => s.start !== input.startsAt).slice(0, 6));
    }
  }

  const tier = effectiveStaff(input.shopId).find((s) => s.id === staffId)?.tier ?? 'stylist';
  const q = priceBasket(shop, services, input.startsAt, now, input.deviceId, tier);
  const travelFeeCents = shop.isMobile ? 1500 : 0;
  const primeListCents = input.prime ? primeSurcharge(q.subtotalCents) : 0;
  // Platinum/Diamond pay less for Prime — out of StyleNow's half, never the salon's.
  const primeCents = Math.round(primeListCents * (1 - customerLevel(input.deviceId).primeDiscountPct / 100));

  // Discounts: voucher first, then loyalty points on the remainder.
  let discountCents = 0;
  let giftCents = 0;
  let stampFree = false;
  let packageUsed = false;
  const discountLines: BreakdownLine[] = [];
  if (input.usePackageId) {
    // A 5er-Karte visit: prepaid, so the whole (single-service) subtotal is
    // covered. The engine re-derives the remaining uses from live bookings —
    // a card cannot be spent twice, and a cancellation returns the use.
    const pk = state.packages.get(input.usePackageId);
    if (!pk || pk.deviceId !== input.deviceId || pk.shopId !== input.shopId) throw new Error('no_package');
    if (input.serviceIds.length !== 1 || input.serviceIds[0] !== pk.serviceId) throw new Error('package_mismatch');
    if (packageRemaining(pk) < 1) throw new Error('package_empty');
    packageUsed = true;
    discountCents += q.subtotalCents;
    discountLines.push({ label: `5er-Karte (${pk.total}er)`, key: 'ln_package', vars: { n: pk.total }, cents: -q.subtotalCents });
  }
  if (input.useStampReward) {
    if (packageUsed) throw new Error('no_stamp_reward'); // one funding source per visit
    // The engine re-checks, not the UI: the reward must actually exist, and a
    // free visit is a whole discount — it does not stack with codes or points.
    const st = stampStatus(input.shopId, input.deviceId);
    if (!st.enabled || st.rewardsAvailable < 1) throw new Error('no_stamp_reward');
    stampFree = true;
    discountCents += q.subtotalCents;
    discountLines.push({ label: `Stempelkarte — ${st.required}. Besuch frei`, cents: -q.subtotalCents });
  }
  /**
   * A standing percentage perk, taken off what is STILL payable rather than
   * off the gross subtotal. Two 30 % perks are 51 % off, not 60 % — stacking
   * them additively let three perks plus a quiet-hour price hand the work
   * away, and with a bad synced percent it could go past free entirely.
   */
  const applyPercentPerk = (pct: number, label: string, key: string): number => {
    if (pct <= 0) return 0;
    const payable = Math.max(q.subtotalCents + primeCents + travelFeeCents - discountCents, 0);
    const cut = Math.min(Math.round((payable * pct) / 100), payable);
    if (cut <= 0) return 0;
    discountCents += cut;
    discountLines.push({ label, key, vars: { pct }, cents: -cut });
    return cut;
  };

  // Membership: the club discount applies to what is still payable, before
  // codes and points — a standing perk, not a coupon. Friend seats of a
  // duo/group share the organizer's deviceId but not the organizer's perks.
  if (!stampFree && !packageUsed && !input.skipAutoPerks) {
    const ms = state.memberships.get(`${input.deviceId}:${input.shopId}`);
    if (ms) applyPercentPerk(ms.discountPct, `Membership −${ms.discountPct}%`, 'ln_membership');
  }
  // Bundle: two or more PAID services in one visit — the shop's combo
  // discount applies itself. The free consultation service is on the same
  // menu, and "cut + free consult" is not a bundle the shop meant to fund.
  // Basket-based, so a duo/group friend seat with the same basket earns it.
  if (!stampFree && !packageUsed && services.filter((s) => s.basePriceCents > 0).length >= 2) {
    const bundlePct = state.bundleDiscounts.get(input.shopId) ?? 0;
    applyPercentPerk(bundlePct, `Bundle −${bundlePct}%`, 'ln_bundle');
  }
  // Birthday club: the shop opted in, the profile carries a birthday, and the
  // visit lands inside the window — the perk applies itself.
  let birthdayApplied = false;
  if (!stampFree && !packageUsed && !input.forPersonId && !input.skipAutoPerks) {
    const perkPct = state.birthdayPerks.get(input.shopId) ?? 0;
    if (perkPct > 0 && birthdayWindow(input.deviceId, input.startsAt)) {
      birthdayApplied = applyPercentPerk(perkPct, `🎂 Birthday −${perkPct}%`, 'ln_birthday') > 0;
    }
  }
  // A friend's code is not money: typed into the voucher field, it is taken
  // as the invite it is.
  if (input.voucherCode?.trim().toUpperCase().startsWith('REF-')) {
    input = { ...input, referralCode: input.referralCode ?? input.voucherCode, voucherCode: undefined };
  }
  if (!stampFree && !packageUsed && input.voucherCode) {
    const v = validateVoucher(input.voucherCode, q.subtotalCents);
    if (!v.ok) throw new Error('voucher_invalid');
    // The engine, not the UI, is the referral gate: own code and second uses bounce.
    if (input.voucherCode.toUpperCase().startsWith('REF-') && !referralUsable(input.voucherCode, input.deviceId)) {
      throw new Error('voucher_invalid');
    }
    const isGift = v.giftBalanceCents !== undefined;
    // A gift card pays real stored value, so it may only cover what is still
    // owed AFTER the percentage perks above — otherwise a membership visit
    // would silently burn more of the card than the bill.
    const payableSoFar = Math.max(q.subtotalCents + primeCents + travelFeeCents - discountCents, 0);
    // A percentage voucher compounds like every other percentage perk (on
    // what is still payable, not the gross), and no voucher may take off
    // more than is left to pay.
    const raw = !isGift && v.voucher.kind === 'percent' ? Math.round((payableSoFar * v.voucher.value) / 100) : v.discountCents;
    const applied = Math.min(raw, payableSoFar);
    discountCents += applied;
    if (isGift) giftCents = applied;
    if (applied > 0) {
      discountLines.push({ label: `${isGift ? 'Gift card' : 'Voucher'} ${v.voucher.code}`, cents: -applied });
    }
  }
  let pointsSpent = 0;
  if (!stampFree && !packageUsed && input.pointsToSpend && input.pointsToSpend > 0) {
    const balance = loyaltyBalance(input.deviceId);
    const remainder = Math.max(q.subtotalCents + primeCents + travelFeeCents - discountCents, 0);
    pointsSpent = Math.min(input.pointsToSpend, balance);
    let pointsValue = Math.floor((pointsSpent / LOYALTY_POINTS_PER_EURO_REDEEMED) * 100);
    pointsValue = Math.min(pointsValue, remainder);
    pointsSpent = Math.ceil((pointsValue / 100) * LOYALTY_POINTS_PER_EURO_REDEEMED);
    if (pointsValue > 0) {
      discountCents += pointsValue;
      discountLines.push({ label: `Loyalty points (${pointsSpent})`, cents: -pointsValue });
    } else {
      pointsSpent = 0;
    }
  }

  const totalCents = Math.max(q.subtotalCents + primeCents + travelFeeCents - discountCents, 0);
  // VAT follows the consideration actually agreed: perks, vouchers, points
  // and free stamp/package visits lower it; a gift card is only a way of
  // paying (a multi-purpose voucher), so its share still carries VAT.
  const grossCents = q.subtotalCents + primeCents;
  const priceCutCents = Math.min(Math.max(discountCents - giftCents, 0), grossCents);
  const netFactor = grossCents === 0 ? 0 : (grossCents - priceCutCents) / grossCents;
  const vatCents = services.reduce((sum, s) => {
    const share = q.subtotalCents === 0 ? 0 : s.basePriceCents / q.baseCents;
    // The Prime premium is part of the service's consideration, so it carries
    // the same VAT as the services it rides on.
    const line = Math.round(grossCents * netFactor * share);
    return sum + Math.round((line * s.vatRateBps) / (10_000 + s.vatRateBps));
  }, 0);
  const depositCents = Math.round((totalCents * shop.depositPercent) / 100);

  const breakdown: BreakdownLine[] = services.map((s) => ({
    label: s.name.en,
    cents: s.basePriceCents,
  }));
  for (const a of q.applied) if (a.deltaCents !== 0) breakdown.push({ label: a.name, cents: a.deltaCents });
  if (primeCents) breakdown.push({ label: `Prime flexible +${PRIME_PERCENT}%`, cents: primeCents });
  if (travelFeeCents) breakdown.push({ label: 'Travel fee', cents: travelFeeCents });
  breakdown.push(...discountLines);

  const id = `bk-${state.seq++}-${now.toString(36)}`;
  const reference = `SN-${(hash(id) % 100_000_000).toString().padStart(8, '0')}`;
  const booking: Booking = {
    id,
    reference,
    deviceId: input.deviceId,
    shopId: input.shopId,
    serviceIds: services.map((s) => s.id),
    staffId,
    startsAt: input.startsAt,
    endsAt: input.startsAt + timing.durationMin * MIN + timing.processingGapMin * MIN + timing.finishMin * MIN,
    // Prime holds no seat — an empty range list keeps it invisible to the
    // availability projection, which is the entire point of the product.
    staffRanges: input.prime ? [] : occupancyForBasket(input.startsAt, services, shop.rules),
    status: 'pending_payment',
    holdExpiresAt: now + HOLD_TTL_SECONDS * 1000,
    quote: { subtotalCents: q.subtotalCents, travelFeeCents, discountCents, vatCents, totalCents, depositCents, breakdown, primeCents: primeCents || undefined, primeListCents: primeListCents !== primeCents ? primeListCents : undefined },
    paidCents: 0,
    guestName: input.guestName,
    guestPhone: input.guestPhone?.trim() || undefined,
    ...frozenCommissionTerms(input),
    marketingOk: input.marketingOk || undefined,
    referredBy: input.referralCode && referralUsable(input.referralCode, input.deviceId) ? state.referralCodes.get(input.referralCode.trim().toUpperCase()) : undefined,
    guestEmail: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.guestEmail?.trim() ?? '') ? input.guestEmail!.trim().slice(0, 120) : undefined,
    guestNote: input.guestNote?.trim() || undefined,
    pointsSpent: pointsSpent || undefined,
    voucherCode: stampFree ? undefined : input.voucherCode || undefined,
    giftCents: giftCents || undefined,
    stampFree: stampFree || undefined,
    packageId: packageUsed ? input.usePackageId : undefined,
    isPrime: input.prime || undefined,
    forPersonId: input.forPersonId || undefined,
    minor: input.forMinor ? { guardianName: input.guardianName!.trim().slice(0, 60) } : undefined,
    access: input.skipAutoPerks ? undefined : careProfile(input.deviceId).access,
    birthdayPerk: birthdayApplied || undefined,
    // The test belongs to a person's skin, and the device only vouches for
    // its owner: booking for a saved person never inherits the owner's test.
    needsPatchTest:
      services.some((s) => s.requiresPatchTest) &&
      (input.forPersonId ? true : !patchTestValid(input.deviceId, input.shopId))
        ? true
        : undefined,
    // A complex treatment booked without ever having talked to the salon —
    // flagged so the stylist plans extra time for the missing conversation.
    needsConsult:
      services.some((s) => s.consultationFirst) && !consultDone(input.deviceId, input.shopId)
        ? true
        : undefined,
    // 18+ services always get the ID flag — a booking "for" someone else
    // especially, but a device's own claim is not proof of age either.
    needsIdCheck: services.some((s) => s.adultsOnly) ? true : undefined,
    // whitelisted, not free text — free text already has the guest note
    occasion: input.occasion && OCCASIONS.includes(input.occasion) ? input.occasion : undefined,
    // the wording as it stood when they signed it, not a pointer to today's
    consent: consentNeeded && input.consentName?.trim()
      ? { text: consentNeeded, name: input.consentName.trim().slice(0, 60), at: now }
      : undefined,
    policySnapshot: { ...shop.policy },
    createdAt: now,
  };
  // A visit that costs nothing (stamp reward, prepaid card, free consultation) carries no fee either.
  const bookingFeeCents = input.noBookingFee || totalCents + giftCents <= 0 ? 0 : bookingFeeFor(input);
  if (bookingFeeCents > 0) booking.bookingFee = { cents: bookingFeeCents, status: 'due' };
  state.bookings.set(id, booking);

  const result: HoldResult = {
    bookingId: id,
    reference,
    holdExpiresAt: booking.holdExpiresAt!,
    quote: booking.quote,
    clientSecret: `demo_pi_${id}`,
    guarantee: cardHoldRequired(booking) ? guaranteeFees(booking) : null,
    bookingFeeCents,
  };
  state.idempotency.set(input.idempotencyKey, result);
  persist();
  return result;
}

/**
 * Two friends, two chairs, the same minute — booked as one act.
 *
 * The first seat goes through the normal hold; the second is then resolved
 * against the REAL roster, not the thinned slot list: any colleague whose
 * working window covers the interval and whose day has no overlap (the first
 * hold already blocks its own stylist, so the pair can never share one). If
 * no second chair exists, the first hold is rolled back entirely and the
 * error carries the times where two chairs ARE free — a half-booked pair is
 * worse than none. Vouchers, gift cards and points stay on the first seat:
 * they belong to the device doing the paying.
 */
export function createDuoHold(
  input: HoldInput,
  friendName: string,
): { first: HoldResult; second: HoldResult } {
  if (input.prime) throw new Error('duo_prime'); // Prime is one squeezed-in seat, not two
  const shop = shopById(input.shopId);
  if (!shop) throw new Error('shop_not_found');

  const first = createHold(input);
  const firstBooking = state.bookings.get(first.bookingId)!;

  const services = input.serviceIds
    .map((id) => serviceOf(shop, id))
    .filter((s): s is SeedService => Boolean(s));
  const timing = aggregate(services);
  const held = occupancyForBasket(input.startsAt, services, shop.rules);
  const isoDate = isoDateOf(input.startsAt);
  const now = Date.now();

  let partnerId: string | null = null;
  for (const st of effectiveStaff(input.shopId)) {
    if (st.id === firstBooking.staffId) continue;
    const day = staffDayOf(shop, st.id, isoDate, now);
    const fits = day.working.some(
      (w) => input.startsAt >= w.start && input.startsAt + timing.durationMin * MIN <= w.end,
    );
    if (fits && !held.some((h) => day.busy.some((x) => overlaps(h, x)))) {
      partnerId = st.id;
      break;
    }
  }

  const rollback = (): never => {
    deleteBooking(first.bookingId);
    state.idempotency.delete(input.idempotencyKey);
    state.idempotency.delete(`${input.idempotencyKey}-duo`);
    // Offer only times where the pair actually fits — chairs AND resources.
    const { slots } = availability(input.shopId, input.serviceIds, isoDate, input.deviceId, null);
    throw new SlotTaken(
      slots
        .filter(
          (s) =>
            s.staffIds.length >= 2 &&
            (s.resourceRoom === undefined || s.resourceRoom >= 2) &&
            s.start !== input.startsAt,
        )
        .slice(0, 6),
    );
  };

  if (!partnerId) rollback();
  // There is exactly one consent field in the booking flow — the organizer's
  // — and no way for a friend to sign anything of their own. Proceeding would
  // either stamp their seat with a signature they never gave, or silently
  // skip the consent this treatment legally needs; both are worse than
  // refusing the pair outright until each chair can sign for itself.
  if (consentRequired(input.shopId, input.serviceIds)) {
    deleteBooking(first.bookingId);
    state.idempotency.delete(input.idempotencyKey);
    throw new Error('duo_consent_required');
  }

  // The friend's seat pays its own way: no codes, points, prepaid cards,
  // stamp rewards or personal flags ride over from the organizer's device.
  let second: HoldResult;
  try {
    second = createHold({
      ...input,
      staffId: partnerId,
      guestName: friendName.trim() || 'Guest',
      // one booking, one customer relationship: the friend's seat is priced like the organizer's
      source: state.bookings.get(first.bookingId)?.source,
      guestPhone: undefined,
      guestNote: undefined,
      voucherCode: undefined,
      pointsToSpend: undefined,
      useStampReward: undefined,
      usePackageId: undefined,
      forPersonId: undefined,
      forMinor: undefined,
      guardianName: undefined,
      // Whoever typed the consent wording signed it for their own chair, not
      // their friend's — carrying the name over would stamp a legally-flagged
      // treatment as consented to by someone who was never in that seat.
      consentName: undefined,
      skipAutoPerks: true,
      noBookingFee: true, // one booking, one fee
      idempotencyKey: `${input.idempotencyKey}-duo`,
    });
  } catch {
    // A half-booked pair is worse than none: the first hold must not survive
    // a second seat that bounced off resource capacity or a race.
    rollback();
    throw new Error('unreachable');
  }

  firstBooking.duoId = first.bookingId;
  const secondBooking = state.bookings.get(second.bookingId)!;
  secondBooking.duoId = first.bookingId;
  // The friend's skin is unknown to this device — a flagged service on the
  // second chair always warrants the patch-test flag.
  if (services.some((s) => s.requiresPatchTest)) secondBooking.needsPatchTest = true;
  persist();
  return { first, second };
}

export function confirmBooking(id: string, payment?: { method: PaymentMethod; label: string }): Booking {
  const b = state.bookings.get(id);
  if (!b) throw new Error('not_found');
  if (b.status === 'confirmed') return b;
  if (b.status !== 'hold' && b.status !== 'pending_payment') throw new HoldExpired();
  if (b.holdExpiresAt && b.holdExpiresAt < Date.now()) throw new HoldExpired();
  // Settling at the counter is a promise, not a payment: the money arrives
  // when the visit does. A shop that asked for a deposit still gets it now —
  // deferring that would defeat the only protection it has against a no-show.
  const atSalon = payment?.method === 'at_salon';
  if (atSalon) {
    if (!payAtSalonOf(b.shopId)) throw new Error('at_salon_not_offered');
    if (b.quote.depositCents > 0) throw new Error('deposit_required');
    if (cardHoldRequired(b) && !b.cardOnFile) throw new Error('card_required');
  }
  // StyleNow's own fee is paid online before the seat is firm, however the visit itself is paid.
  // A party is one booking: its fee hangs on the first seat and opens the others too.
  if (((b.duoId && state.bookings.get(b.duoId)) || b).bookingFee?.status === 'due') throw new Error('booking_fee_required');
  // Two holds can quote the same card; only one of them can actually spend it.
  if (b.voucherCode && b.giftCents) {
    const card = state.giftCards.get(b.voucherCode);
    if (!card || card.balanceCents < b.giftCents) throw new Error('gift_insufficient');
  }
  b.status = 'confirmed';
  b.confirmedAt = Date.now();
  if (b.replaces) {
    const old = state.bookings.get(b.replaces);
    if (old) old.replacedBy = b.id;
  }
  b.holdExpiresAt = null;
  b.paidCents = atSalon ? 0 : b.quote.depositCents > 0 ? b.quote.depositCents : b.quote.totalCents;
  if (payment) b.payment = payment;
  redeemGiftCard(b); // the moment the promise is real, the card pays its share
  persist();
  emitBookingEvent('confirmed', b);
  return b;
}

export function cancelBooking(
  id: string,
  opts: { preview: boolean; by: 'customer' | 'shop'; isNoShow?: boolean; reason?: CancelReason },
): { feeCents: number; refundCents: number; reason: string; booking: Booking } {
  const b = state.bookings.get(id);
  if (!b) throw new Error('not_found');
  // Only a visit that is still ahead can be called off; a no-show only once
  // it was firmly booked. Anything else would refund money for work done or
  // re-run the fee on a booking that was already settled.
  if (!['hold', 'pending_payment', 'confirmed'].includes(b.status)) throw new Error('not_cancellable');
  if (opts.isNoShow && b.status !== 'confirmed') throw new Error('not_cancellable');
  // Marking a no-show takes money from a real card: never before the visit was even due.
  if (opts.isNoShow && !opts.preview && b.cardOnFile && Date.now() < b.startsAt) throw new Error('too_early');
  // A late-cancellation fee is a percentage of the work that was booked. Any
  // shampoo sold on a previous visit rode along in totalCents and quietly
  // inflated the fee — goods nobody is cancelling. In preview mode nothing is
  // actually unwound, so the retail total is subtracted here to preview the
  // same figure the real run will land on.
  const retailCents = retailCentsOf(b);
  if (opts.preview) {
    const outcome = cancellationOutcome({
      totalCents: Math.max(0, b.quote.totalCents - retailCents),
      paidCents: b.paidCents,
      startsAt: b.startsAt,
      cancelledAt: Date.now(),
      freeUntilHours: b.policySnapshot.freeUntilHours,
      lateFeePercent: b.policySnapshot.lateFeePercent,
      noShowFeePercent: b.policySnapshot.noShowFeePercent,
      isNoShow: opts.isNoShow ?? false,
      cancelledBy: opts.by,
    });
    return { ...outcome, booking: b };
  }
  const wasConfirmed = b.status === 'confirmed';
  // The visit is off, so the products on it were never handed over. Take
  // them back off the bill and put them back on the shelf — newest first, so
  // each index stays valid as the list shrinks, and before the status moves,
  // because removeRetail rightly refuses to touch a cancelled booking. This
  // runs BEFORE the cancellation fee is worked out: removeRetail can itself
  // correct paidCents/refundedCents (its own overpay guard, for a booking
  // that was already settled in full), and the fee calculation below must
  // see that corrected figure — computing it from the pre-unwind paidCents
  // and then applying both adjustments independently double-counts the
  // retail correction on top of the fee refund.
  for (let i = (b.retail ?? []).length - 1; i >= 0; i--) {
    try {
      removeRetail(b.shopId, b.id, i);
    } catch {
      // nothing to undo — the bill stands as it is
    }
  }
  const outcome = cancellationOutcome({
    totalCents: b.quote.totalCents,
    paidCents: b.paidCents,
    startsAt: b.startsAt,
    cancelledAt: Date.now(),
    freeUntilHours: b.policySnapshot.freeUntilHours,
    lateFeePercent: b.policySnapshot.lateFeePercent,
    noShowFeePercent: b.policySnapshot.noShowFeePercent,
    isNoShow: opts.isNoShow ?? false,
    cancelledBy: opts.by,
  });
  b.status = opts.isNoShow
    ? 'no_show'
    : opts.by === 'customer'
      ? 'cancelled_by_customer'
      : 'cancelled_by_shop';
  b.cancellation = outcome;
  b.cancelledAt = Date.now();
  // Asked once, at the only moment the answer is known — and from a fixed
  // list, so a year of them can actually be counted.
  if (opts.reason && CANCEL_REASONS.includes(opts.reason)) b.cancelReason = opts.reason;
  // Settle the money, don't just calculate it. The refund leaves the shop's
  // books; what stays behind is the fee. Without this the booking kept
  // showing the deposit as paid and the customer never got it back.
  b.refundedCents = (b.refundedCents ?? 0) + outcome.refundCents;
  b.paidCents = Math.max(b.paidCents - outcome.refundCents, 0);
  returnGiftCardShare(b, opts);
  // The salon called it off: the customer gets StyleNow's booking fee back as well.
  if (opts.by === 'shop' && !opts.isNoShow) releaseBookingFee(b.id);
  // A shop cancelling on short notice ruined someone's plan. The apology is
  // automatic and paid by the shop — policy, not mood.
  if (opts.by === 'shop' && !opts.isNoShow && wasConfirmed) mintGoodwill(b);
  // The freed seat is worth money the moment it exists: offer it to the
  // first person already waiting for that day, without a human in between.
  if (wasConfirmed) autoOfferFreedSlot(b);
  persist();
  if (wasConfirmed) emitBookingEvent('cancelled', b);
  return { ...outcome, booking: b };
}

/**
 * A cancellation just freed a seat — walk the day's waitlist (oldest first)
 * and hand the exact start to the first entry whose own services genuinely
 * fit it. One live offer at a time; the 30-minute lapse rules are unchanged.
 */
function autoOfferFreedSlot(b: Booking): void {
  if (b.startsAt <= Date.now()) return;
  const iso = isoDateOf(b.startsAt);
  const candidates = [...state.waitlist.values()]
    .filter((w) => w.shopId === b.shopId && w.isoDate === iso && !liveOffer(w) && w.deviceId !== b.deviceId)
    // Higher levels are offered a freed seat first; within a level, first come first served.
    .sort((a, c) => customerLevel(c.deviceId).rank - customerLevel(a.deviceId).rank || a.createdAt - c.createdAt);
  for (const w of candidates) {
    try {
      offerWaitlistSlot(b.shopId, w.id, b.startsAt);
      return; // first taker gets it; the next lapse is the next chance
    } catch {
      // their services don't fit this exact start — try the next person
    }
  }
}

export const GOODWILL_CENTS = 500;
export const GOODWILL_NOTICE_HOURS = 24;

/**
 * A €5 sorry-voucher, minted once per booking when the shop pulls the rug
 * late. `ruinedStartsAt` is the slot the customer had planned around — on a
 * reschedule the booking's startsAt already holds the NEW time by the time
 * this runs, and gating on that would apologise for the wrong thing.
 */
function mintGoodwill(b: Booking, ruinedStartsAt = b.startsAt): void {
  if (b.goodwill) return;
  if (ruinedStartsAt - Date.now() >= GOODWILL_NOTICE_HOURS * 36e5) return;
  if (ruinedStartsAt <= Date.now()) return; // backfilled history is not a ruined plan
  let code = '';
  do {
    const part = () =>
      Array.from({ length: 4 }, () => GIFT_ALPHABET[Math.floor(Math.random() * GIFT_ALPHABET.length)]).join('');
    code = `GC-${part()}-${part()}`;
  } while (state.giftCards.has(code));
  state.giftCards.set(code, {
    code,
    shopId: b.shopId,
    initialCents: GOODWILL_CENTS,
    balanceCents: GOODWILL_CENTS,
    buyerDeviceId: b.deviceId,
    fromName: 'Goodwill',
    createdAt: Date.now(),
    redemptions: [],
  });
  b.goodwill = { code, at: Date.now() };
}

/**
 * Reschedule (move) a booking to a new time and/or stylist. The seat contract
 * is unchanged: the new window must be free (the booking's own current seat
 * doesn't count against it), otherwise SlotTaken with alternatives.
 */
export function rescheduleBooking(
  shopId: string,
  bookingId: string,
  newStartsAt: number,
  newStaffId?: string | null,
  /**
   * Set when the *customer* is doing the moving. Two extra rules apply that
   * the front desk is not bound by: it must be their own booking, and it must
   * still be inside the free-cancellation window — otherwise moving would be
   * a way to dodge the late fee the policy exists to charge.
   */
  opts: { byDevice?: string } = {},
): Booking {
  const b = state.bookings.get(bookingId);
  if (!b || b.shopId !== shopId) throw new Error('not_found');
  if (!['confirmed', 'pending_payment'].includes(b.status)) throw new Error('not_movable');
  if (opts.byDevice) {
    if (b.deviceId !== opts.byDevice) throw new Error('not_yours');
    if (Date.now() > b.startsAt - b.policySnapshot.freeUntilHours * 36e5) throw new Error('too_late');
  }
  // A customer (or a Prime booking, which skips the slot grid) can only move
  // forward in time; the front desk may still correct a visit after the fact.
  if ((opts.byDevice || b.isPrime) && newStartsAt <= Date.now()) throw new Error('past');
  const movedFrom = b.startsAt;
  const shop = shopById(shopId);
  if (!shop) throw new Error('shop_not_found');
  const services = b.serviceIds
    .map((id) => serviceOf(shop, id))
    .filter((x): x is SeedService => Boolean(x));
  const timing = aggregate(services);
  const staffId = newStaffId ?? b.staffId;
  const now = Date.now();
  const isoDate = isoDateOf(newStartsAt);

  // A Prime booking holds no seat, so moving it needs no seat either — only
  // the doors matter, same rule as when it was sold.
  if (b.isPrime) {
    const startMin = minuteOfDay(newStartsAt);
    const okHours = primeWindowsFor(shopId, isoDate).some(
      (w) => startMin >= w.startMin && startMin + timing.durationMin <= w.endMin,
    );
    if (!okHours) throw new PrimeUnavailable('closed');
  } else {
    const day = staffDayOf(shop, staffId, isoDate, now, b.id);
    const held = occupancyForBasket(newStartsAt, services, shop.rules);
    const inWindow = day.working.some(
      (w) => newStartsAt >= w.start && newStartsAt + timing.durationMin * MIN <= w.end,
    );
    if (!inWindow || held.some((h) => day.busy.some((x) => overlaps(h, x)))) {
      const { slots } = availability(shopId, b.serviceIds, isoDate, b.deviceId, newStaffId ?? null);
      throw new SlotTaken(slots.slice(0, 6));
    }
    // A move obeys the same bottleneck as a fresh hold: the chair being free
    // is not enough when every basin/colour station is already taken. The
    // booking's own current seat does not count against it.
    if (resourceConflict(shopId, services, newStartsAt, newStartsAt + timing.durationMin * MIN, b.id)) {
      const { slots } = availability(shopId, b.serviceIds, isoDate, b.deviceId, newStaffId ?? null);
      throw new SlotTaken(slots.slice(0, 6));
    }
    b.staffRanges = held;
  }

  const prevStaffId = b.staffId;
  b.staffId = staffId;
  // A moved booking is a different appointment: a late-announcement made
  // about the old time says nothing about the new one.
  if (newStartsAt !== b.startsAt) delete b.lateByMin;
  b.startsAt = newStartsAt;
  b.endsAt = newStartsAt + (timing.durationMin + timing.processingGapMin + timing.finishMin) * MIN;
  if (opts.byDevice) {
    b.movedAt = Date.now();
    b.movedFromStartsAt = movedFrom;
  } else {
    // The front desk did this — the customer deserves to hear about it, the
    // mirror image of the shop hearing about customer moves.
    if (newStartsAt !== movedFrom) {
      b.shopMovedAt = Date.now();
      b.movedFromStartsAt = movedFrom;
      // Moving someone the same day is the small sibling of cancelling on
      // them — same automatic apology, gated on the slot they lost.
      if (b.status === 'confirmed' && movedFrom - Date.now() < GOODWILL_NOTICE_HOURS * 36e5) mintGoodwill(b, movedFrom);
    }
    if (staffId !== prevStaffId) b.reassignedAt = Date.now();
  }
  persist();
  emitBookingEvent('moved', b);
  return b;
}

/**
 * A booking created by the shop for a customer (walk-in or phone). Same seat
 * semantics as online checkout — the EXCLUDE contract still applies — but no
 * payment step: it confirms immediately and is settled at the shop.
 */
export function createShopBooking(
  shopId: string,
  serviceIds: string[],
  staffId: string | null,
  startsAt: number,
  guestName: string,
  contact?: { phone?: string; note?: string; consentName?: string },
): Booking {
  const hold = createHold({
    shopId,
    serviceIds,
    staffId,
    startsAt,
    deviceId: `shop:${shopId}`,
    guestName,
    guestPhone: contact?.phone,
    guestNote: contact?.note,
    // The desk has a real person in front of them who can sign — same gate as
    // online checkout, satisfied by whoever is typing the name at the till
    // rather than the booking silently going through unconsented.
    consentName: contact?.consentName,
    idempotencyKey: `shopbk-${shopId}-${startsAt}-${state.seq}`,
  });
  const b = confirmBooking(hold.bookingId);
  b.paidCents = 0; // settled at the shop
  // Something recorded after the fact already happened; leaving it "confirmed"
  // would put a past appointment back on the list of things still to come.
  if (startsAt < Date.now()) b.status = 'completed';
  persist();
  return b;
}

/**
 * A standing appointment: the same time, the same stylist, every N weeks.
 *
 * The regular is the salon's whole economics and the customer's whole habit,
 * yet every platform makes them re-book from scratch each visit. This books
 * the next occurrences in one gesture — each one through the same
 * hold-and-confirm path as any booking, so the no-double-booking contract
 * holds for every member of the series.
 *
 * Dates where the slot is already taken are SKIPPED and reported, not
 * silently shifted: "your usual Tuesday 14:00 is full on 6 Oct" is
 * information the customer must see, and quietly booking 15:30 instead is
 * how a standing appointment loses its meaning. Payment for future members
 * is settled at the salon — the platform holds seats, not months of money.
 */
export function bookSeries(
  deviceId: string,
  bookingId: string,
  everyWeeks: number,
  count: number,
): { booked: Booking[]; skippedDates: number[] } {
  const b = state.bookings.get(bookingId);
  if (!b || b.deviceId !== deviceId) throw new Error('not_yours');
  if (!['confirmed', 'pending_payment'].includes(b.status)) throw new Error('not_bookable');
  if (b.isPrime) throw new Error('prime_series'); // prime is flexible capacity, a series follows the grid
  if (![1, 2, 3, 4, 6, 8].includes(everyWeeks) || count < 1 || count > 12) throw new Error('bad_series');

  const booked: Booking[] = [];
  const skippedDates: number[] = [];
  // "Same time in N weeks" means the same Berlin wall clock, not the same UTC
  // instant — adding fixed milliseconds would slide every visit after a DST
  // switch by an hour, off the roster grid the original seat sits on.
  const baseIso = isoDateOf(b.startsAt);
  const minutes = minuteOfDay(b.startsAt);
  for (let k = 1; k <= count; k++) {
    const target = atMinute(addDays(baseIso, everyWeeks * 7 * k), minutes);
    // Rerunning the same series must not double it: a member already holding
    // this exact seat counts as done, not as a new booking.
    const dup = [...state.bookings.values()].some(
      (x) => x.seriesId === bookingId && x.startsAt === target && !x.status.startsWith('cancelled'),
    );
    if (dup) {
      skippedDates.push(target);
      continue;
    }
    try {
      // createHold is the seat authority: roster window + no overlap. The
      // browsing slot list deliberately thins free times to shape demand, and
      // a standing appointment must not be refused by merchandising — nor by
      // the public booking horizon: reserving beyond it is exactly the
      // privilege a regular's series has over a walk-up browser.
      const hold = createHold({
        shopId: b.shopId,
        serviceIds: b.serviceIds,
        staffId: b.staffId,
        startsAt: target,
        deviceId,
        // a standing appointment is the same customer relationship as the booking it repeats
        source: isOwnBooking(b) ? 'salon_link' : undefined,
        guestName: b.guestName,
        guestPhone: b.guestPhone,
        guestNote: b.guestNote,
        // The original booking already carries a signature for this exact
        // treatment — but only that exact treatment: if the shop has edited
        // its consent wording since they signed, carrying the old name
        // forward would freeze a NEW document (today's wording) under a
        // signature given for a document the guest never saw. Only satisfy
        // the gate this way when the wording genuinely has not moved; if it
        // has, the occurrence is skipped and reported below like any other
        // refusal, rather than silently fabricating a fresh consent record.
        consentName: b.consent && b.consent.text === consentRequired(b.shopId, b.serviceIds) ? b.consent.name : undefined,
        noBookingFee: true, // nobody is at a checkout here; the first booking carried it
        idempotencyKey: `series-${bookingId}-${k}-${target}`,
      });
      const child = confirmBooking(hold.bookingId);
      child.paidCents = 0; // settled at the salon, visit by visit
      // The guest agreed to the card guarantee for this appointment and its repeats.
      if (b.cardOnFile && cardHoldRequired(child)) child.cardOnFile = { ...b.cardOnFile };
      if (b.marketingOk) child.marketingOk = true;
      child.seriesId = bookingId;
      booked.push(child);
    } catch (e) {
      // A slot that's gone and a consent that no longer matches what was
      // signed are the same kind of refusal from the series' point of view:
      // this one occurrence cannot be booked as-is, the rest still can.
      if (e instanceof SlotTaken || (e instanceof Error && e.message === 'consent_required')) {
        skippedDates.push(target);
        continue;
      }
      throw e;
    }
  }
  if (booked.length > 0) {
    b.seriesId = bookingId;
    persist();
  }
  return { booked, skippedDates };
}

// --- one stylist's week -----------------------------------------------------

export interface StaffWeekDayView {
  iso: string;
  /** rostered windows that day, epoch ms */
  working: Interval[];
  blocks: CalendarBlock[];
  rosteredMin: number;
  /** minutes actually sold — bookings and walk-ins, clipped to the roster */
  soldMin: number;
}

/**
 * Seven days of one person's chair: what is rostered, what is sold, and where
 * the holes are. The day view answers "who is next"; this answers "how is my
 * week going" for a stylist and "which day is nobody buying" for the owner —
 * the same axis as the day calendar so the two read as one instrument.
 */
export function staffWeek(shopId: string, staffId: string, fromIso: string): StaffWeekDayView[] {
  const shop = shopById(shopId);
  if (!shop) return [];
  const now = Date.now();

  return Array.from({ length: 7 }, (_, i) => addDays(fromIso, i)).map((iso) => {
    const dStart = dayStart(iso);
    const day: Interval = { start: dStart, end: dStart + 24 * 60 * MIN };
    const working = staffWindows(shop, staffId, iso);
    const blocks: CalendarBlock[] = seedBusy(staffId, iso, working).map((b) => ({
      kind: 'walk_in',
      start: b.start,
      end: b.end,
    }));
    for (const b of state.bookings.values()) {
      if (b.staffId !== staffId || b.shopId !== shopId || !bookingBlocks(b, now)) continue;
      if (!overlaps({ start: b.startsAt, end: b.endsAt }, day)) continue;
      blocks.push({
        kind: 'booking',
        bookingId: b.id,
        reference: b.reference,
        guestName: b.guestName,
        serviceNames: b.serviceIds.map((id) => serviceOf(shop, id)?.name.en ?? id),
        status: b.status,
        totalCents: b.quote.totalCents,
        prime: b.isPrime || undefined,
        start: b.startsAt,
        end: b.endsAt,
      });
    }
    blocks.sort((a, b) => a.start - b.start);

    const rosteredMin = working.reduce((n, w) => n + (w.end - w.start) / MIN, 0);
    // Sold time is counted inside the roster only: a Prime squeeze at 19:45
    // on a shift that ends at 20:00 sells 15 rostered minutes, not its whole
    // duration — utilisation above 100% would be a lie about the roster.
    const soldMin = blocks.reduce((n, b) => {
      for (const w of working) {
        const s = Math.max(b.start, w.start);
        const e = Math.min(b.end, w.end);
        if (e > s) n += (e - s) / MIN;
      }
      return n;
    }, 0);

    return { iso, working, blocks, rosteredMin, soldMin: Math.min(soldMin, rosteredMin) };
  });
}

export function getBooking(id: string): Booking | undefined {
  return state.bookings.get(id);
}

export function bookingsForDevice(deviceId: string): Booking[] {
  const now = Date.now();
  return [...state.bookings.values()]
    .filter((b) => {
      if (b.deviceId !== deviceId || b.status === 'hold') return false;
      // An abandoned checkout whose hold timed out is not an appointment —
      // listing it as "Payment pending" until its start date would be a lie.
      if (b.status === 'pending_payment' && (b.holdExpiresAt ?? 0) < now) return false;
      return true;
    })
    .sort((a, b) => b.startsAt - a.startsAt);
}

// ---------------------------------------------------------------------------
// dashboard
// ---------------------------------------------------------------------------

export interface CalendarBlock {
  kind: 'booking' | 'walk_in';
  bookingId?: string;
  reference?: string;
  guestName?: string;
  serviceNames?: string[];
  status?: BookingStatus;
  totalCents?: number;
  /** Sold as Prime flexible — an extra squeezed in on top of the grid. */
  prime?: boolean;
  start: number;
  end: number;
}

export function dashboardOverview(shopId: string, isoDate: string) {
  const shop = shopById(shopId);
  if (!shop) throw new Error('shop_not_found');
  const now = Date.now();
  const dStart = dayStart(isoDate);
  const dEnd = dStart + 24 * 60 * MIN;
  const dayInterval: Interval = { start: dStart, end: dEnd };

  const staffRows = effectiveStaff(shopId).map((st) => {
    const working = staffWindows(shop, st.id, isoDate);
    const blocks: CalendarBlock[] = seedBusy(st.id, isoDate, working).map((b) => ({
      kind: 'walk_in',
      start: b.start,
      end: b.end,
    }));
    for (const b of state.bookings.values()) {
      if (b.staffId !== st.id || !bookingBlocks(b, now)) continue;
      if (!overlaps({ start: b.startsAt, end: b.endsAt }, dayInterval)) continue;
      blocks.push({
        kind: 'booking',
        bookingId: b.id,
        reference: b.reference,
        guestName: b.guestName,
        serviceNames: b.serviceIds.map((id) => serviceOf(shop, id)?.name.en ?? id),
        status: b.status,
        totalCents: b.quote.totalCents,
        prime: b.isPrime || undefined,
        start: b.startsAt,
        end: b.endsAt,
      });
    }
    blocks.sort((a, b) => a.start - b.start);
    return { staffId: st.id, name: st.name, role: st.role, tier: st.tier, locationId: st.locationId ?? null, commissionPercent: st.commissionPercent ?? 0, languages: st.languages ?? [], shifts: st.shifts, working, blocks };
  });

  const todaysBookings = [...state.bookings.values()]
    .filter((b) => b.shopId === shopId && b.startsAt >= dStart && b.startsAt < dEnd && b.status !== 'hold')
    .sort((a, b) => a.startsAt - b.startsAt);

  const revenueCents = todaysBookings
    .filter((b) => ['confirmed', 'completed'].includes(b.status))
    .reduce((sum, b) => sum + b.quote.totalCents, 0);

  const week = Array.from({ length: 7 }, (_, i) => {
    const iso = addDays(isoDate, i - 6);
    const s = dayStart(iso);
    const e = s + 24 * 60 * MIN;
    const real = [...state.bookings.values()]
      .filter(
        (b) => b.shopId === shopId && b.startsAt >= s && b.startsAt < e && ['confirmed', 'completed'].includes(b.status),
      )
      .reduce((sum, b) => sum + b.quote.totalCents, 0);
    // Walk-in noise gives the chart a believable baseline.
    const noise = (hash(`${shopId}:${iso}:rev`) % 40_000) + 25_000;
    return { iso, revenueCents: real + noise };
  });

  const riskyKeys = new Set(
    customersForShop(shopId)
      .filter((c) => c.noShows > 0)
      .map((c) => c.key),
  );

  return {
    shop: {
      id: shop.id,
      name: shop.name,
      emoji: shop.emoji,
      logoUrl: getShopLogo(shop.id),
      services: effectiveServices(shop.id),
      pricingRules: effectiveRules(shop.id).map((r) => ({ ...r, enabled: !state.ruleDisabled.has(r.id) })),
      depositPercent: shop.depositPercent,
      policy: shop.policy,
      locations: shopLocations(shop.id),
    },
    isoDate,
    occupancyPct: occupancyPct(shop, isoDate, now),
    revenueCents,
    bookingCount: todaysBookings.length,
    staffRows,
    bookings: todaysBookings.map((b) => ({
      id: b.id,
      vip: (state.vips.get(shopId) ?? []).includes(customerKeyOf(b)),
      risky: riskyKeys.has(customerKeyOf(b)),
      reference: b.reference,
      guestName: b.guestName,
      guestPhone: b.guestPhone ?? '',
      guestNote: b.guestNote ?? '',
      // so a stylist can write into the customer record straight from their day
      customerKey: customerKeyOf(b),
      serviceIds: b.serviceIds,
      serviceNames: b.serviceIds.map((id) => serviceOf(shop, id)?.name.en ?? id),
      staffId: b.staffId,
      staffName: effectiveStaff(shopId).find((s) => s.id === b.staffId)?.name ?? '—',
      startsAt: b.startsAt,
      endsAt: b.endsAt,
      status: b.status,
      totalCents: b.quote.totalCents,
      paidCents: b.paidCents,
      payMethod: b.payment?.method ?? null,
      // card guarantee: what a no-show may cost, and what became of the fee
      cardLabel: b.cardOnFile?.label ?? null,
      noShowFeeCents: b.cardOnFile ? Math.max(0, guaranteeFees(b).noShowCents - b.paidCents) : 0,
      feeCharge: b.feeCharge ? { status: b.feeCharge.status, cents: b.feeCharge.cents } : null,
      // the shop's half of a no-show or late-cancellation fee that was paid
      feeShareCents: salonFeeCents(b),
      settledBy: b.settledBy ?? null,
      checkedInAt: b.checkedInAt ?? null,
      // the last colour formula on file for this customer — for the stand-in
      techFormula: latestTechRecord(shopId, customerKeyOf(b))?.record.formula ?? null,
      needsPatchTest: b.needsPatchTest ?? false,
      needsConsult: b.needsConsult ?? false,
      needsIdCheck: b.needsIdCheck ?? false,
      allergies: careProfile(b.deviceId).allergies,
      guardianName: b.minor?.guardianName ?? null,
      access: b.access ?? null,
      occasion: b.occasion ?? null,
      lateByMin: b.lateByMin ?? null,
      refPhotos: b.refPhotos ?? [],
      consentName: b.consent?.name ?? null,
      retail: b.retail ?? [],
      durationHint: durationHint(shopId, customerKeyOf(b))?.avgOverrunMin ?? null,
    })),
    week,
  };
}

export function setBookingStatus(
  shopId: string,
  bookingId: string,
  status: 'completed' | 'no_show' | 'cancelled_by_shop',
  /**
   * How the rest was handed over at the counter. The drawer at day close
   * expects the cash ones and not the card ones, so guessing is not good
   * enough — the floor says which it was.
   */
  settledBy?: 'cash' | 'card',
): Booking {
  const b = state.bookings.get(bookingId);
  if (!b || b.shopId !== shopId) throw new Error('not_found');
  if (status === 'completed') {
    // Re-completing settles a later shelf sale; anything else must have been booked.
    if (b.status !== 'confirmed' && b.status !== 'completed') throw new Error('not_completable');
    b.status = 'completed';
    b.completedAt = Date.now();
    // Without cash functions the visit completes, but what changed hands at the
    // salon is not ours to record: paidCents stays what was paid online.
    if (cashFunctionsOn(shopId)) {
      b.paidCents = b.quote.totalCents;
      if (settledBy) b.settledBy = settledBy;
    }
    accrueCommission(b);
    creditReferral(b);
    persist();
    return b;
  }
  return cancelBooking(bookingId, {
    preview: false,
    by: 'shop',
    isNoShow: status === 'no_show',
  }).booking;
}

export function patchService(
  shopId: string,
  serviceId: string,
  patch: { basePriceCents?: number; durationMin?: number; dynamicPricing?: boolean; categoryId?: string; requiresPatchTest?: boolean; consultationFirst?: boolean; resource?: 'basin' | 'colour' | null },
): void {
  const shop = shopById(shopId);
  if (!shop || !effectiveServices(shopId).some((s) => s.id === serviceId)) throw new Error('not_found');
  const current = state.serviceOverrides.get(serviceId) ?? {};
  // "No resource" must survive persistence: undefined-valued keys vanish in
  // JSON, which would resurrect a seeded marker on reload — null is the
  // explicit, serialisable "cleared" that wins over the seed in the spread.
  const { resource, ...rest } = patch;
  const merged: Partial<SeedService> = { ...current, ...rest };
  if (resource !== undefined) merged.resource = resource;
  state.serviceOverrides.set(serviceId, merged);
  persist();
}

export function toggleRule(shopId: string, ruleId: string): boolean {
  const shop = shopById(shopId);
  if (!shop || !effectiveRules(shopId).some((r) => r.id === ruleId)) throw new Error('not_found');
  if (state.ruleDisabled.has(ruleId)) state.ruleDisabled.delete(ruleId);
  else state.ruleDisabled.add(ruleId);
  persist();
  return !state.ruleDisabled.has(ruleId);
}

// ---------------------------------------------------------------------------
// customer-facing booking view (shared by the API route and the local backend)
// ---------------------------------------------------------------------------

export interface BookingView {
  id: string;
  reference: string;
  status: BookingStatus;
  startsAt: number;
  endsAt: number;
  totalCents: number;
  paidCents: number;
  refundedCents: number;
  depositCents: number;
  cancellation: { feeCents: number; refundCents: number; reason: string } | null;
  policy: { freeUntilHours: number; lateFeePercent: number; noShowFeePercent: number };
  shop: { id: string; slug: string; name: string; emoji: string; district: string; gradient: [string, string] } | null;
  services: Array<{ name: { en: string; de: string }; emoji: string }>;
  serviceIds: string[];
  staffId: string;
  staffName: string | null;
  review: { rating: number; text: string; date: string } | null;
  tipCents: number;
  isPrime: boolean;
  /** what the receipt needs: the priced lines and the VAT inside the total */
  vatCents: number;
  breakdown: BreakdownLine[];
  /** the shop's street address at the time of viewing — a Beleg must carry it */
  shopAddress: string;
  /** how the online part was paid, presentation-safe — null means at the salon */
  payment: { method: PaymentMethod; label: string } | null;
  guestName: string;
  seriesId: string | null;
  duoId: string | null;
  customerMemo: string | null;
  forPersonId: string | null;
  /** the automatic sorry-voucher a late shop cancel/move minted, if any */
  goodwillCode: string | null;
  checkedInAt: number | null;
  needsPatchTest: boolean;
  wouldRepeat: boolean;
  birthdayPerk: boolean;
  lateByMin: number | null;
  refPhotos: ShopPhoto[];
  retail: Array<{ itemId: string; name: string; priceCents: number; qty: number }>;
  settledBy: 'cash' | 'card' | null;
  /** the card guaranteeing this visit (masked) and what happened to a fee */
  cardLabel: string | null;
  feeCharge: { status: FeeCharge['status']; cents: number } | null;
  /** StyleNow's booking fee, once paid */
  bookingFee: { cents: number; refunded: boolean } | null;
}

export function bookingsForDeviceView(deviceId: string): BookingView[] {
  return bookingsForDevice(deviceId).map((b) => {
    const shop = shopById(b.shopId);
    return {
      id: b.id,
      reference: b.reference,
      status: b.status,
      startsAt: b.startsAt,
      endsAt: b.endsAt,
      totalCents: b.quote.totalCents,
      paidCents: b.paidCents,
      refundedCents: b.refundedCents ?? 0,
      depositCents: b.quote.depositCents,
      cancellation: b.cancellation ?? null,
      policy: b.policySnapshot,
      shop: shop
        ? { id: shop.id, slug: shop.slug, name: shop.name, emoji: shop.emoji, district: shop.district, gradient: shop.gradient }
        : null,
      services: b.serviceIds.map((id) => {
        const s = shop ? serviceOf(shop, id) : undefined;
        return s ? { name: s.name, emoji: s.emoji } : { name: { en: id, de: id }, emoji: '✨' };
      }),
      serviceIds: b.serviceIds,
      staffId: b.staffId,
      staffName: shop ? effectiveStaff(shop.id).find((s) => s.id === b.staffId)?.name ?? null : null,
      review: b.review ?? null,
      tipCents: b.tipCents ?? 0,
      vatCents: b.quote.vatCents,
      breakdown: b.quote.breakdown,
      shopAddress: shop?.address ?? '',
      payment: b.payment ?? null,
      guestName: b.guestName,
      seriesId: b.seriesId ?? null,
      duoId: b.duoId ?? null,
      customerMemo: b.customerMemo ?? null,
      forPersonId: b.forPersonId ?? null,
      goodwillCode: b.goodwill?.code ?? null,
      checkedInAt: b.checkedInAt ?? null,
      needsPatchTest: b.needsPatchTest ?? false,
      wouldRepeat: b.wouldRepeat ?? false,
      birthdayPerk: b.birthdayPerk ?? false,
      lateByMin: b.lateByMin ?? null,
      refPhotos: b.refPhotos ?? [],
      retail: b.retail ?? [],
      settledBy: b.settledBy ?? null,
      cardLabel: b.cardOnFile?.label ?? null,
      feeCharge: b.feeCharge ? { status: b.feeCharge.status, cents: b.feeCharge.cents } : null,
      // paid, or given back — a fee nobody ever paid is not worth a line
      bookingFee: b.bookingFee && b.bookingFee.status !== 'due' ? { cents: b.bookingFee.cents, refunded: b.bookingFee.status !== 'paid' } : null,
      isPrime: b.isPrime ?? false,
    };
  });
}

// ---------------------------------------------------------------------------
// vouchers & loyalty
// ---------------------------------------------------------------------------

// --- gift cards (Gutscheine) ------------------------------------------------
//
// The salon's oldest revenue product: money paid today for a visit somebody
// else takes later. A card is bought for a euro amount, carries a code in an
// unambiguous alphabet, and redeems through the same voucher field checkout
// already has — partially, keeping its remaining balance, until it is empty.
// The balance is only ever deducted when a booking actually confirms; a hold
// that dies takes nothing with it.

export interface GiftCard {
  code: string;
  shopId: string;
  initialCents: number;
  balanceCents: number;
  buyerDeviceId: string;
  toName?: string;
  fromName?: string;
  message?: string;
  payment?: { method: PaymentMethod; label: string };
  createdAt: number;
  redemptions: Array<{ at: number; cents: number; reference: string }>;
  /** Set when the card was bought as "one balayage at X" rather than an amount. */
  serviceId?: string;
  serviceName?: { en: string; de: string };
}

export const GIFT_MIN_CENTS = 1000;
export const GIFT_MAX_CENTS = 50000;

/** No 0/O, 1/I/L — a code read over the phone must survive the phone. */
const GIFT_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/** Mint without persisting — buyCorporateBatch mints up to 50 in one go. */
function mintGiftCard(
  shopId: string,
  deviceId: string,
  amountCents: number,
  opts: { toName?: string; fromName?: string; message?: string } = {},
  payment?: { method: PaymentMethod; label: string },
): GiftCard {
  if (!shopById(shopId)) throw new Error('shop_not_found');
  if (amountCents < GIFT_MIN_CENTS || amountCents > GIFT_MAX_CENTS) throw new Error('bad_amount');
  let code = '';
  do {
    const part = () =>
      Array.from({ length: 4 }, () => GIFT_ALPHABET[Math.floor(Math.random() * GIFT_ALPHABET.length)]).join('');
    code = `GC-${part()}-${part()}`;
  } while (state.giftCards.has(code));
  const card: GiftCard = {
    code,
    shopId,
    initialCents: amountCents,
    balanceCents: amountCents,
    buyerDeviceId: deviceId,
    toName: opts.toName?.trim() || undefined,
    fromName: opts.fromName?.trim() || undefined,
    message: opts.message?.trim() || undefined,
    payment,
    createdAt: Date.now(),
    redemptions: [],
  };
  state.giftCards.set(code, card);
  return card;
}

export function buyGiftCard(
  shopId: string,
  deviceId: string,
  amountCents: number,
  opts: { toName?: string; fromName?: string; message?: string } = {},
  payment?: { method: PaymentMethod; label: string },
): GiftCard {
  assertSaleAllowed(shopId, payment);
  const card = mintGiftCard(shopId, deviceId, amountCents, opts, payment);
  persist();
  return card;
}

export function giftCard(code: string): GiftCard | null {
  return state.giftCards.get(code.trim().toUpperCase()) ?? null;
}

// --- corporate packages ------------------------------------------------------

export const CORP_MIN_CARDS = 5;
export const CORP_MAX_CARDS = 50;

/** Volume discount: 5+ cards → 5 %, 10+ → 10 %, 20+ → 15 %. */
export function corporateDiscountPct(count: number): number {
  if (count >= 20) return 15;
  if (count >= 10) return 10;
  if (count >= CORP_MIN_CARDS) return 5;
  return 0;
}

/**
 * One order, N ordinary gift cards: the company pays once (with the volume
 * discount), hands the codes to the team, and every code redeems at checkout
 * like any other gift card — full face value, the discount was the buyer's.
 */
export function buyCorporateBatch(
  shopId: string,
  deviceId: string,
  company: string,
  count: number,
  amountCents: number,
  payment?: { method: PaymentMethod; label: string },
): CorporateBatch {
  if (!shopById(shopId)) throw new Error('shop_not_found');
  const name = company.trim().slice(0, 60);
  if (!name) throw new Error('company_required');
  if (!Number.isInteger(count) || count < CORP_MIN_CARDS || count > CORP_MAX_CARDS) throw new Error('bad_count');
  if (amountCents < GIFT_MIN_CENTS || amountCents > GIFT_MAX_CENTS) throw new Error('bad_amount');
  assertSaleAllowed(shopId, payment);
  const discountPct = corporateDiscountPct(count);
  const codes: string[] = [];
  // mint, don't buy: one persist for the whole order, not one per card
  for (let i = 0; i < count; i++) {
    codes.push(mintGiftCard(shopId, deviceId, amountCents, { fromName: name }, payment).code);
  }
  const batch: CorporateBatch = {
    id: `cb-${state.seq++}-${Date.now().toString(36)}`,
    shopId,
    deviceId,
    company: name,
    count,
    amountCents,
    paidCents: Math.round((count * amountCents * (100 - discountPct)) / 100),
    discountPct,
    codes,
    createdAt: Date.now(),
  };
  state.corporate.set(batch.id, batch);
  persist();
  return batch;
}

export function myCorporateBatches(deviceId: string): CorporateBatch[] {
  return [...state.corporate.values()].filter((b) => b.deviceId === deviceId).sort((a, b) => b.createdAt - a.createdAt);
}

/** The shop's B2B view: orders, revenue, and how much is still unredeemed. */
export function corporateBatchesForShop(shopId: string): {
  batches: CorporateBatch[];
  paidCents: number;
  outstandingCents: number;
} {
  const batches = [...state.corporate.values()].filter((b) => b.shopId === shopId).sort((a, b) => b.createdAt - a.createdAt);
  const outstandingCents = batches.reduce(
    (n, b) => n + b.codes.reduce((m, code) => m + (state.giftCards.get(code)?.balanceCents ?? 0), 0),
    0,
  );
  return { batches, paidCents: batches.reduce((n, b) => n + b.paidCents, 0), outstandingCents };
}

export function giftCardsForDevice(deviceId: string): GiftCard[] {
  return [...state.giftCards.values()]
    .filter((c) => c.buyerDeviceId === deviceId)
    .sort((a, b) => b.createdAt - a.createdAt);
}

/**
 * The liability view: what was sold, and how much of it is still unredeemed.
 * Corporate-batch cards are excluded — they live in the B2B section, and
 * counting them here would book the same order twice (and at face value,
 * when the company actually paid the discounted price).
 */
export function giftCardsForShop(shopId: string): {
  soldCount: number;
  soldCents: number;
  outstandingCents: number;
  cards: GiftCard[];
} {
  const corpCodes = new Set(
    [...state.corporate.values()].filter((b) => b.shopId === shopId).flatMap((b) => b.codes),
  );
  const cards = [...state.giftCards.values()]
    .filter((c) => c.shopId === shopId && !corpCodes.has(c.code))
    .sort((a, b) => b.createdAt - a.createdAt);
  return {
    soldCount: cards.length,
    soldCents: cards.reduce((n, c) => n + c.initialCents, 0),
    outstandingCents: cards.reduce((n, c) => n + c.balanceCents, 0),
    cards,
  };
}

/** Called once, on the hold→confirmed transition. Clamped, never negative. */
function redeemGiftCard(b: Booking): void {
  if (!b.voucherCode || !b.giftCents) return;
  const card = state.giftCards.get(b.voucherCode);
  if (!card) return;
  const cents = Math.min(card.balanceCents, b.giftCents);
  if (cents <= 0) return;
  card.balanceCents -= cents;
  card.redemptions.push({ at: Date.now(), cents, reference: b.reference });
}

/**
 * The card's share of a called-off visit goes back on the card, under the
 * same policy as money: a free cancellation returns all of it, a late one or
 * a no-show keeps the fee's share.
 */
function returnGiftCardShare(b: Booking, opts: { by: 'customer' | 'shop'; isNoShow?: boolean }): void {
  if (!b.voucherCode) return;
  const card = state.giftCards.get(b.voucherCode);
  if (!card) return;
  const spent = card.redemptions.filter((r) => r.reference === b.reference).reduce((n, r) => n + r.cents, 0);
  if (spent <= 0) return;
  const back = cancellationOutcome({
    totalCents: spent,
    paidCents: spent,
    startsAt: b.startsAt,
    cancelledAt: Date.now(),
    freeUntilHours: b.policySnapshot.freeUntilHours,
    lateFeePercent: b.policySnapshot.lateFeePercent,
    noShowFeePercent: b.policySnapshot.noShowFeePercent,
    isNoShow: opts.isNoShow ?? false,
    cancelledBy: opts.by,
  }).refundCents;
  if (back <= 0) return;
  card.balanceCents += back;
  card.redemptions.push({ at: Date.now(), cents: -back, reference: b.reference });
}

export type VoucherResult =
  | { ok: true; voucher: Voucher; discountCents: number; giftBalanceCents?: number }
  | { ok: false; reason: 'unknown_code' | 'min_subtotal' | 'empty_card'; minSubtotalCents?: number };

export function validateVoucher(code: string, subtotalCents: number): VoucherResult {
  // Referral codes are invites, not money (they raise the inviter's level);
  // createHold takes one typed here as the invite it is.
  if (state.referralCodes.has(code.trim().toUpperCase())) return { ok: false, reason: 'unknown_code' };
  // Gift cards share the voucher field — one box at checkout, not two.
  const card = state.giftCards.get(code.trim().toUpperCase());
  if (card) {
    if (card.balanceCents <= 0) return { ok: false, reason: 'empty_card' };
    const discountCents = Math.min(card.balanceCents, subtotalCents);
    return {
      ok: true,
      voucher: {
        code: card.code,
        label: { en: 'Gift card', de: 'Gutschein' },
        kind: 'fixed_cents',
        value: card.balanceCents,
        minSubtotalCents: 0,
      },
      discountCents,
      giftBalanceCents: card.balanceCents,
    };
  }
  const voucher = VOUCHERS.find((v) => v.code === code.trim().toUpperCase());
  if (!voucher) return { ok: false, reason: 'unknown_code' };
  if (subtotalCents < voucher.minSubtotalCents) {
    return { ok: false, reason: 'min_subtotal', minSubtotalCents: voucher.minSubtotalCents };
  }
  const discountCents =
    voucher.kind === 'percent'
      ? Math.round((subtotalCents * voucher.value) / 100)
      : Math.min(voucher.value, subtotalCents);
  return { ok: true, voucher, discountCents };
}

/** 1 point per euro on completed visits (tips included); spending is recorded on the booking. */
export function loyaltyBalance(deviceId: string): number {
  const now = Date.now();
  let earned = 0;
  let spent = 0;
  for (const b of state.bookings.values()) {
    if (b.deviceId !== deviceId) continue;
    if (b.status === 'completed') {
      earned += Math.floor(((b.quote.totalCents + (b.tipCents ?? 0)) / 100) * LOYALTY_EARN_PER_EURO);
    }
    if (['hold', 'pending_payment', 'confirmed', 'completed'].includes(b.status)) {
      // A hold that timed out never becomes a sale — mirror bookingBlocks and
      // give the reserved points back, or they'd be locked up forever.
      if ((b.status === 'hold' || b.status === 'pending_payment') && (b.holdExpiresAt ?? 0) < now) continue;
      spent += b.pointsSpent ?? 0;
    }
  }
  return Math.max(earned - spent, 0);
}

// ---------------------------------------------------------------------------
// reviews & tips (stored on the booking)
// ---------------------------------------------------------------------------

export function setReview(bookingId: string, rating: number, text: string, tags?: ReviewTag[]): Booking {
  const b = state.bookings.get(bookingId);
  if (!b) throw new Error('not_found');
  if (b.status !== 'completed') throw new Error('not_completed');
  const clean = (tags ?? []).filter((tg) => REVIEW_TAGS.includes(tg)).slice(0, REVIEW_TAGS.length);
  b.review = {
    rating: Math.min(Math.max(Math.round(rating), 1), 5),
    text: text.slice(0, 500),
    date: isoDateOf(Date.now()),
    tags: clean.length > 0 ? clean : undefined,
  };
  persist();
  return b;
}

/** How often each tag was picked — for the shop, and per stylist. */
export function reviewTagStats(shopId: string): {
  total: Partial<Record<ReviewTag, number>>;
  byStaff: Record<string, Partial<Record<ReviewTag, number>>>;
} {
  const total: Partial<Record<ReviewTag, number>> = {};
  const byStaff: Record<string, Partial<Record<ReviewTag, number>>> = {};
  for (const b of state.bookings.values()) {
    if (b.shopId !== shopId || !b.review?.tags) continue;
    for (const tg of b.review.tags) {
      total[tg] = (total[tg] ?? 0) + 1;
      const per = byStaff[b.staffId] ?? (byStaff[b.staffId] = {});
      per[tg] = (per[tg] ?? 0) + 1;
    }
  }
  return { total, byStaff };
}

export function setTip(bookingId: string, tipCents: number): Booking {
  const b = state.bookings.get(bookingId);
  if (!b) throw new Error('not_found');
  if (b.status !== 'completed') throw new Error('not_completed');
  b.tipCents = Math.min(Math.max(Math.round(tipCents), 0), 50_000);
  persist();
  return b;
}

export interface UserReview {
  author: string;
  rating: number;
  text: string;
  date: string;
  serviceNames: Array<{ en: string; de: string }>;
  reply: { text: string; at: string } | null;
  tags: ReviewTag[];
}

/** Same reviews, plus what the shop needs to answer them. */
export interface ShopReview extends UserReview {
  bookingId: string;
  staffName: string | null;
}

export function userReviewsForShop(shopId: string): UserReview[] {
  const shop = shopById(shopId);
  const out: UserReview[] = [];
  for (const b of state.bookings.values()) {
    if (b.shopId !== shopId || !b.review) continue;
    out.push({
      author: b.guestName,
      rating: b.review.rating,
      text: b.review.text,
      date: b.review.date,
      serviceNames: b.serviceIds.map((id) => (shop ? serviceOf(shop, id)?.name : undefined) ?? { en: id, de: id }),
      reply: b.reviewReply ?? null,
      tags: b.review.tags ?? [],
    });
  }
  return out.sort((a, b) => (a.date < b.date ? 1 : -1));
}

/** Reviews for the operator: newest first, unanswered ones first of all. */
export function shopReviews(shopId: string): ShopReview[] {
  const shop = shopById(shopId);
  const out: ShopReview[] = [];
  for (const b of state.bookings.values()) {
    if (b.shopId !== shopId || !b.review) continue;
    out.push({
      bookingId: b.id,
      author: b.guestName,
      rating: b.review.rating,
      text: b.review.text,
      date: b.review.date,
      serviceNames: b.serviceIds.map((id) => (shop ? serviceOf(shop, id)?.name : undefined) ?? { en: id, de: id }),
      reply: b.reviewReply ?? null,
      tags: b.review.tags ?? [],
      staffName: effectiveStaff(shopId).find((s) => s.id === b.staffId)?.name ?? null,
    });
  }
  return out.sort((a, b) => {
    // An unanswered review is work; answered ones are archive.
    if (!a.reply !== !b.reply) return a.reply ? 1 : -1;
    return a.date < b.date ? 1 : -1;
  });
}

export function setReviewReply(shopId: string, bookingId: string, text: string): void {
  const b = state.bookings.get(bookingId);
  if (!b || b.shopId !== shopId || !b.review) throw new Error('not_found');
  const trimmed = text.trim();
  if (trimmed) b.reviewReply = { text: trimmed, at: todayIso() };
  else delete b.reviewReply;
  persist();
}

// ---------------------------------------------------------------------------
// waitlist (device-scoped)
// ---------------------------------------------------------------------------

export function joinWaitlist(deviceId: string, shopId: string, serviceIds: string[], isoDate: string): WaitlistEntry {
  const existing = [...state.waitlist.values()].find(
    (w) => w.deviceId === deviceId && w.shopId === shopId && w.isoDate === isoDate,
  );
  if (existing) return existing;
  const entry: WaitlistEntry = {
    id: `wl-${state.seq++}-${Date.now().toString(36)}`,
    deviceId,
    shopId,
    serviceIds,
    isoDate,
    createdAt: Date.now(),
  };
  state.waitlist.set(entry.id, entry);
  persist();
  return entry;
}

export function leaveWaitlist(id: string): void {
  state.waitlist.delete(id);
  persist();
}

export interface WaitlistView extends Omit<WaitlistEntry, 'offer'> {
  /** live offer only — a lapsed one is not shown */
  offer?: { startsAt: number; expiresAt: number };
  shop: { slug: string; name: string; emoji: string } | null;
  serviceNames: Array<{ en: string; de: string }>;
}

// ---------------------------------------------------------------------------
// HR overview — one row per employee for a date range
// ---------------------------------------------------------------------------

export interface HrRow {
  staffId: string;
  name: string;
  role: { en: string; de: string };
  tier: 'senior' | 'stylist';
  email: string;
  phone: string;
  employedSince: string;
  weeklyHours: number;
  locationId: string | null;
  notes: string;
  absences: Absence[];
  /** minutes the person is actually rostered in the range (absences removed) */
  scheduledMin: number;
  /** minutes taken by confirmed/completed bookings */
  bookedMin: number;
  bookingCount: number;
  revenueCents: number;
  utilisationPct: number;
  absentDays: number;
}

// --- customers -------------------------------------------------------------

export interface CustomerRow {
  /** stable id for this person *at this shop* */
  key: string;
  name: string;
  phone: string;
  visits: number;
  /** completed + confirmed spend, excluding cancelled bookings */
  spentCents: number;
  firstVisit: number | null;
  lastVisit: number | null;
  nextVisit: number | null;
  noShows: number;
  cancellations: number;
  /** starred by the shop — the regulars worth going the extra mile for */
  vip: boolean;
  /** what they book most often */
  favouriteService: { id: string; name: { en: string; de: string }; emoji: string } | null;
  /** notes the customer left on their bookings, newest first */
  customerNotes: string[];
  /** private note the shop keeps about them */
  shopNote: string;
  averageRating: number | null;
  /** from the business's imported list, no booking here yet */
  imported?: boolean;
}

/**
 * A phone number identifies a person better than a device does — the same
 * customer books from a laptop and then a phone, and a salon books them from
 * the front desk. So the phone wins when we have one; otherwise fall back to
 * the device, and lastly to the name typed at the counter.
 */
/**
 * The key this device already uses at this shop, if it has booked there —
 * a customer whose bookings are keyed by phone must not sprout a second,
 * device-keyed thread the moment they ask a question, because the inbox on
 * both sides is addressed per shop.
 */
export function threadKeyForDevice(shopId: string, deviceId: string): string {
  let best: Booking | null = null;
  for (const b of state.bookings.values()) {
    if (b.deviceId !== deviceId || b.shopId !== shopId || b.status === 'hold') continue;
    if (!best || b.createdAt > best.createdAt) best = b;
  }
  return best ? customerKeyOf(best) : `d:${deviceId}`;
}

function customerKeyOf(b: Booking): string {
  const phone = (b.guestPhone ?? '').replace(/[^\d+]/g, '');
  if (phone.length >= 6) return `p:${phone}`;
  if (!b.deviceId.startsWith('shop:')) return `d:${b.deviceId}`;
  return `n:${b.guestName.trim().toLowerCase()}`;
}

/**
 * Everyone who has ever booked at this shop, most recently seen first.
 *
 * Memoised, because it is not cheap: it groups every booking the shop has ever
 * taken — three months of trading is several thousand rows — and both the
 * Customers tab and the message inbox ask for it, the inbox on every change.
 * Uncached it blocked the main thread for over a second each time, which is how
 * an unread badge ends up a second behind the click that cleared it.
 */
export const customersForShop = memoByShop(function customersForShopUncached(shopId: string): CustomerRow[] {
  const shop = shopById(shopId);
  if (!shop) return [];
  const now = Date.now();
  const groups = new Map<string, Booking[]>();
  for (const b of state.bookings.values()) {
    if (b.shopId !== shopId) continue;
    if (b.status === 'pending_payment' && (b.holdExpiresAt ?? 0) < now) continue; // dead hold
    const key = customerKeyOf(b);
    const bucket = groups.get(key);
    if (bucket) bucket.push(b);
    else groups.set(key, [b]);
  }

  const rows: CustomerRow[] = [];
  for (const [key, bookings] of groups) {
    bookings.sort((a, b) => a.startsAt - b.startsAt);
    const kept = bookings.filter((b) => ['confirmed', 'completed'].includes(b.status));
    const past = kept.filter((b) => b.startsAt <= now);
    const future = kept.filter((b) => b.startsAt > now);

    const serviceCount = new Map<string, number>();
    for (const b of kept) for (const id of b.serviceIds) serviceCount.set(id, (serviceCount.get(id) ?? 0) + 1);
    const topId = [...serviceCount.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    const topService = topId ? serviceOf(shop, topId) : undefined;

    const ratings = bookings.map((b) => b.review?.rating).filter((r): r is number => typeof r === 'number');
    // The latest name and phone win — people correct their details over time.
    const latest = [...bookings].reverse();

    rows.push({
      key,
      name: latest.find((b) => b.guestName.trim())?.guestName ?? '—',
      phone: latest.find((b) => b.guestPhone)?.guestPhone ?? '',
      visits: past.length,
      spentCents: kept.reduce((sum, b) => sum + b.quote.totalCents + (b.tipCents ?? 0), 0),
      firstVisit: past[0]?.startsAt ?? null,
      lastVisit: past[past.length - 1]?.startsAt ?? null,
      vip: (state.vips.get(shopId) ?? []).includes(key),
      nextVisit: future[0]?.startsAt ?? null,
      noShows: bookings.filter((b) => b.status === 'no_show').length,
      cancellations: bookings.filter((b) => b.status.startsWith('cancelled')).length,
      favouriteService: topService ? { id: topService.id, name: topService.name, emoji: topService.emoji } : null,
      customerNotes: latest.map((b) => b.guestNote).filter((n): n is string => !!n),
      shopNote: state.customerNotes.get(`${shopId}:${key}`) ?? '',
      averageRating: ratings.length ? Math.round((ratings.reduce((a, r) => a + r, 0) / ratings.length) * 10) / 10 : null,
    });
  }

  // Customers the business brought along and who have not booked here yet.
  const imported = state.importedCustomers.get(shopId) ?? [];
  if (imported.length) {
    const tails = new Set<string>();
    const mails = new Set<string>();
    for (const b of state.bookings.values()) {
      if (b.shopId !== shopId) continue;
      const t = phoneTail(b.guestPhone);
      if (t) tails.add(t);
      if (b.guestEmail) mails.add(b.guestEmail.toLowerCase());
    }
    for (const c of imported) {
      const t = phoneTail(c.phone);
      if ((t && tails.has(t)) || (c.email && mails.has(c.email))) continue; // already in the list through a booking
      const key = `i:${t || c.email}`;
      rows.push({
        key, name: c.name, phone: c.phone, visits: 0, spentCents: 0, firstVisit: null, lastVisit: null, nextVisit: null, noShows: 0, cancellations: 0,
        vip: (state.vips.get(shopId) ?? []).includes(key), favouriteService: null, customerNotes: [], shopNote: state.customerNotes.get(`${shopId}:${key}`) ?? '', averageRating: null, imported: true,
      });
    }
  }

  return rows.sort((a, b) => (b.lastVisit ?? b.nextVisit ?? 0) - (a.lastVisit ?? a.nextVisit ?? 0));
});

// --- messages --------------------------------------------------------------

/**
 * A message between a salon and one of its customers.
 *
 * Until now the only way for a shop to reach somebody was the phone number on
 * the booking, and the only way for a customer to reach a shop was to ring
 * during opening hours. Both are fine for "I'm running ten minutes late" and
 * hopeless for "can you do Saturday instead?" — which is the question that
 * otherwise becomes a cancellation.
 *
 * A thread is keyed by shop and customer, not by booking, because people are
 * continuous and appointments are not: last month's colour and next month's
 * cut are the same conversation.
 */
export interface Message {
  id: string;
  from: 'shop' | 'customer';
  text: string;
  at: number;
  /** when the *other* side read it, null while unread */
  readAt: number | null;
}

export interface ThreadSummary {
  shopId: string;
  shopName: string;
  shopEmoji: string;
  shopSlug: string;
  customerKey: string;
  customerName: string;
  customerPhone: string;
  lastMessage: Message | null;
  /** unread by whoever asked for the list */
  unread: number;
  /** their next appointment here, so a reply can be answered in context */
  nextVisit: number | null;
}

const threadKey = (shopId: string, customerKey: string) => `${shopId}:${customerKey}`;

export function messageThread(shopId: string, customerKey: string): Message[] {
  return state.messages.get(threadKey(shopId, customerKey)) ?? [];
}

export function sendMessage(
  shopId: string,
  customerKey: string,
  from: 'shop' | 'customer',
  text: string,
): Message | null {
  const body = text.trim().slice(0, 1000);
  if (!body) return null;
  const msg: Message = {
    id: `m-${state.seq++}-${Date.now().toString(36)}`,
    from,
    text: body,
    at: Date.now(),
    readAt: null,
  };
  const key = threadKey(shopId, customerKey);
  const thread = [...(state.messages.get(key) ?? []), msg];

  // Nobody is at the desk during a closure — say so once, with the return
  // date, instead of letting the message sit in silence for a week.
  if (from === 'customer') {
    const today = todayIso();
    const closure = (state.closures.get(shopId) ?? []).find((c) => today >= c.from && today <= c.to);
    if (closure) {
      const back = addDays(closure.to, 1);
      const marker = `🤖 ${back}`;
      const alreadySaid = thread.some((m) => m.from === 'shop' && m.text.startsWith(marker));
      if (!alreadySaid) {
        thread.push({
          id: `m-${state.seq++}-${Date.now().toString(36)}`,
          from: 'shop',
          text: `${marker} · Wir haben vorübergehend geschlossen und antworten ab ${back}. / We are temporarily closed and will reply from ${back}.`,
          at: Date.now() + 1,
          readAt: null,
        });
      }
    }
  }

  state.messages.set(key, thread);
  persist();
  emitMessageEvent(shopId, customerKey, msg);
  return msg;
}

/** Mark everything the other side sent as read. */
export function markThreadRead(shopId: string, customerKey: string, reader: 'shop' | 'customer'): void {
  const key = threadKey(shopId, customerKey);
  const thread = state.messages.get(key);
  if (!thread) return;
  const now = Date.now();
  let changed = false;
  const next = thread.map((m) => {
    if (m.from === reader || m.readAt !== null) return m;
    changed = true;
    return { ...m, readAt: now };
  });
  if (!changed) return;
  state.messages.set(key, next);
  persist();
}

function unreadFor(thread: Message[], reader: 'shop' | 'customer'): number {
  return thread.filter((m) => m.from !== reader && m.readAt === null).length;
}

function summarise(
  shopId: string,
  customerKey: string,
  thread: Message[],
  reader: 'shop' | 'customer',
  person: { name: string; phone: string; nextVisit: number | null },
): ThreadSummary | null {
  const shop = shopById(shopId);
  if (!shop) return null;
  return {
    shopId,
    shopName: shop.name,
    shopEmoji: shop.emoji,
    shopSlug: shop.slug,
    customerKey,
    customerName: person.name,
    customerPhone: person.phone,
    lastMessage: thread[thread.length - 1] ?? null,
    unread: unreadFor(thread, reader),
    nextVisit: person.nextVisit,
  };
}

/**
 * The salon's inbox.
 *
 * Every customer who has ever booked gets a row, not only the ones who have
 * written — the shop's most useful message is usually the first one, and an
 * inbox that only lists existing conversations makes starting one impossible.
 * Rows with unread messages come first, then live conversations by recency,
 * then everybody else the way the customer list sorts them.
 */
export function shopThreads(shopId: string): ThreadSummary[] {
  const rows = customersForShop(shopId);
  const out: ThreadSummary[] = [];
  for (const c of rows) {
    const thread = messageThread(shopId, c.key);
    const s = summarise(shopId, c.key, thread, 'shop', {
      name: c.name,
      phone: c.phone,
      nextVisit: c.nextVisit,
    });
    if (s) out.push(s);
  }
  // Quote requests arrive from people who have never booked — their thread
  // exists only in the message map, and an inbox that hides it loses the
  // sale the feature exists to start.
  const known = new Set(rows.map((c) => c.key));
  for (const [k, thread] of state.messages) {
    if (!k.startsWith(`${shopId}:`)) continue;
    const key = k.slice(shopId.length + 1);
    if (known.has(key) || thread.length === 0) continue;
    const s = summarise(shopId, key, thread, 'shop', { name: '', phone: '', nextVisit: null });
    if (s) out.push(s);
  }
  return out.sort((a, b) => {
    if (a.unread !== b.unread) return b.unread - a.unread;
    return (b.lastMessage?.at ?? 0) - (a.lastMessage?.at ?? 0);
  });
}

/**
 * The customer's side: one thread per salon they have booked with.
 *
 * Their key can differ from shop to shop — a phone typed at one counter, a
 * device at another — so it is derived from their own bookings rather than
 * assumed, exactly the way the shop derived it.
 */
export function threadsForDevice(deviceId: string): ThreadSummary[] {
  const groups = new Map<string, { shopId: string; key: string; bookings: Booking[] }>();
  for (const b of state.bookings.values()) {
    if (b.deviceId !== deviceId || b.status === 'hold') continue;
    const key = customerKeyOf(b);
    const id = threadKey(b.shopId, key);
    const bucket = groups.get(id);
    if (bucket) bucket.bookings.push(b);
    else groups.set(id, { shopId: b.shopId, key, bookings: [b] });
  }

  // A quote request starts the conversation BEFORE any booking exists — a
  // thread with messages but no bookings must still reach its owner, or the
  // shop's answer lands in a room the customer cannot enter.
  const ownKey = `d:${deviceId}`;
  for (const k of state.messages.keys()) {
    const sep = k.indexOf(':');
    const shopId = k.slice(0, sep);
    const key = k.slice(sep + 1);
    if (key !== ownKey || groups.has(k) || !shopById(shopId)) continue;
    groups.set(k, { shopId, key, bookings: [] });
  }

  const now = Date.now();
  const out: ThreadSummary[] = [];
  for (const g of groups.values()) {
    g.bookings.sort((a, b) => a.startsAt - b.startsAt);
    const latest = [...g.bookings].reverse();
    const upcoming = g.bookings.find(
      (b) => b.startsAt > now && ['confirmed', 'pending_payment'].includes(b.status),
    );
    const s = summarise(g.shopId, g.key, messageThread(g.shopId, g.key), 'customer', {
      name: latest.find((b) => b.guestName.trim())?.guestName ?? '',
      phone: latest.find((b) => b.guestPhone)?.guestPhone ?? '',
      nextVisit: upcoming?.startsAt ?? null,
    });
    if (s) out.push(s);
  }
  return out.sort((a, b) => {
    if (a.unread !== b.unread) return b.unread - a.unread;
    return (b.lastMessage?.at ?? 0) - (a.lastMessage?.at ?? 0);
  });
}

/** Badge counts, cheap enough to poll. */
export function unreadForShop(shopId: string): number {
  let n = 0;
  for (const [key, thread] of state.messages) {
    if (!key.startsWith(`${shopId}:`)) continue;
    n += unreadFor(thread, 'shop');
  }
  return n;
}

export function unreadForDevice(deviceId: string): number {
  return threadsForDevice(deviceId).reduce((sum, t) => sum + t.unread, 0);
}

// --- billing: what a shop's receipts must say ------------------------------

/**
 * The legal identity a German Beleg carries.
 *
 * Three fields and a flag, because that is genuinely all a B2C service receipt
 * needs beyond what the booking already knows (research: §14/§33 UStG via the
 * IHK guides; the 2025 E-Rechnung mandate is B2B-only, so a structured XML
 * invoice is deliberately out of scope here). The flag matters most:
 * a Kleinunternehmer under §19 UStG must NOT show VAT — showing it anyway
 * would make the salon owe the stated tax — so the receipt renderer switches
 * to the exemption sentence instead of the VAT block.
 */
export interface BillingProfile {
  /** the legal name receipts are issued under — often not the salon's brand */
  legalName: string;
  /** Steuernummer or USt-IdNr. — one of them belongs on a full Rechnung */
  taxId: string;
  /** §19 UStG Kleinunternehmer: no VAT shown, exemption sentence instead */
  smallBusiness: boolean;
  /** how the salon is reached for invoice questions — the E-Rechnung rules
   *  (BR-DE-2, PEPPOL) require a seller contact and electronic address */
  email: string;
  phone: string;
}

export function billingProfile(shopId: string): BillingProfile {
  const stored = state.billing.get(shopId);
  if (stored) return stored;
  // A workable default for shops that never opened the settings: the brand
  // name as legal name, and a deterministic demo Steuernummer in the Berlin
  // format — obviously replaced by the real one the moment the owner types it.
  const shop = shopById(shopId);
  const h = shopId.split('').reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 100000, 7);
  return {
    legalName: shop?.name ?? '',
    taxId: `30/${(h % 900) + 100}/${(h % 90000) + 10000}`,
    smallBusiness: false,
    email: `${shop?.slug ?? shopId}@stylenow.example`,
    phone: `+49 30 ${(h % 900000) + 100000}`,
  };
}

export function setBillingProfile(shopId: string, profile: BillingProfile): void {
  state.billing.set(shopId, {
    legalName: profile.legalName.trim().slice(0, 120),
    taxId: profile.taxId.trim().slice(0, 40),
    smallBusiness: Boolean(profile.smallBusiness),
    email: profile.email.trim().slice(0, 120),
    phone: profile.phone.trim().slice(0, 40),
  });
  persist();
}

// --- notifications ---------------------------------------------------------

/**
 * Something the person should glance at: an appointment coming up, a message
 * waiting, an offer about to lapse, a booking that just arrived.
 *
 * Notices are *derived*, not stored. Every one of them is a restatement of
 * state that already exists — a booking, a thread, an offer — so storing them
 * as rows would create a second copy that could disagree with the first
 * ("notification says 14:00, booking was moved to 15:00"). Deriving them means
 * a moved booking moves its reminder and a read thread retracts its notice,
 * with no cleanup code. What IS per-device is the "seen up to" watermark, and
 * that lives in the client's own storage, not here.
 *
 * The payload is structured rather than pre-written text so the client renders
 * it in the viewer's language.
 */
export interface AppNotice {
  /** stable across recomputations, so the client can tell old from new */
  id: string;
  kind:
    | 'appt_soon'
    | 'appt_tomorrow'
    | 'message'
    | 'offer'
    | 'booking_new'
    | 'booking_moved'
    | 'timeoff'
    // the mirror image of booking_moved: the SHOP changed something and the
    // customer's bell says so
    | 'appt_moved'
    | 'staff_changed'
    // the operator's morning digest: today at a glance
    | 'digest'
    // "you're usually due about now" — derived from the customer's own rhythm
    | 'rebook_due'
    // a late shop-side cancel/move minted an automatic sorry-voucher
    | 'goodwill';
  /** when this became worth showing — the badge counts notices after the watermark */
  at: number;
  /** where tapping it goes */
  href: string;
  shopId: string;
  shopName: string;
  shopEmoji: string;
  /** counterpart's name — the customer for a shop notice, empty otherwise */
  who: string;
  /** appointment start / offered start, when the notice is about a time */
  startsAt: number | null;
  serviceNames: Array<{ en: string; de: string }>;
  /** first line of the message, for message notices */
  preview: string;
  /** unread count, for message notices */
  count: number;
}

const bySoonest = (a: AppNotice, b: AppNotice) => b.at - a.at;

/** The customer's side: their own appointments, messages, offers. */
export function noticesForDevice(deviceId: string): AppNotice[] {
  const now = Date.now();
  const out: AppNotice[] = [];

  for (const b of state.bookings.values()) {
    if (b.deviceId !== deviceId) continue;
    if (!['confirmed', 'pending_payment'].includes(b.status)) continue;
    if (b.startsAt <= now) continue;
    const shop = shopById(b.shopId);
    if (!shop) continue;
    const base = {
      href: '/bookings',
      shopId: shop.id,
      shopName: shop.name,
      shopEmoji: shop.emoji,
      who: '',
      startsAt: b.startsAt,
      serviceNames: b.serviceIds.map((id) => serviceOf(shop, id)?.name ?? { en: id, de: id }),
      preview: '',
      count: 0,
    };
    // Two reminders, the way a person actually wants them: one the day
    // before to plan around it, one shortly before to leave on time.
    const hoursAway = (b.startsAt - now) / 36e5;
    if (hoursAway <= 3) {
      out.push({ ...base, id: `soon-${b.id}`, kind: 'appt_soon', at: b.startsAt - 3 * 36e5 });
    } else if (hoursAway <= 26) {
      out.push({ ...base, id: `tmrw-${b.id}`, kind: 'appt_tomorrow', at: b.startsAt - 26 * 36e5 });
    }

    // The shop touched this appointment — moved it, or handed it to a
    // different stylist. Recent changes only; old history is not news.
    const changeCutoff = now - 7 * 864e5;
    if (b.shopMovedAt && b.shopMovedAt >= changeCutoff) {
      out.push({
        ...base,
        id: `shmv-${b.id}-${b.shopMovedAt}`,
        kind: 'appt_moved',
        at: b.shopMovedAt,
        preview: b.movedFromStartsAt ? String(b.movedFromStartsAt) : '',
      });
    }
    if (b.reassignedAt && b.reassignedAt >= changeCutoff) {
      out.push({
        ...base,
        id: `rsgn-${b.id}-${b.reassignedAt}`,
        kind: 'staff_changed',
        at: b.reassignedAt,
        who: effectiveStaff(shop.id).find((s) => s.id === b.staffId)?.name ?? '',
      });
    }
  }

  for (const t of threadsForDevice(deviceId)) {
    if (t.unread === 0 || !t.lastMessage) continue;
    out.push({
      id: `msg-${t.shopId}-${t.lastMessage.id}`,
      kind: 'message',
      at: t.lastMessage.at,
      href: `/messages?shop=${t.shopId}`,
      shopId: t.shopId,
      shopName: t.shopName,
      shopEmoji: t.shopEmoji,
      who: '',
      startsAt: null,
      serviceNames: [],
      preview: t.lastMessage.text,
      count: t.unread,
    });
  }

  for (const w of state.waitlist.values()) {
    if (w.deviceId !== deviceId) continue;
    const offer = liveOffer(w);
    if (!offer) continue;
    const shop = shopById(w.shopId);
    if (!shop) continue;
    out.push({
      id: `offer-${w.id}-${offer.startsAt}`,
      kind: 'offer',
      at: w.offer!.offeredAt,
      href: '/bookings',
      shopId: shop.id,
      shopName: shop.name,
      shopEmoji: shop.emoji,
      who: '',
      startsAt: offer.startsAt,
      serviceNames: w.serviceIds.map((id) => serviceOf(shop, id)?.name ?? { en: id, de: id }),
      preview: '',
      count: 0,
    });
  }

  // The automatic apology: a late shop-side cancel/move minted a voucher.
  const goodwillCutoff = now - 7 * 864e5;
  for (const b of state.bookings.values()) {
    if (b.deviceId !== deviceId || !b.goodwill || b.goodwill.at < goodwillCutoff) continue;
    const shop = shopById(b.shopId);
    if (!shop) continue;
    out.push({
      id: `gw-${b.id}`,
      kind: 'goodwill',
      at: b.goodwill.at,
      href: '/bookings',
      shopId: shop.id,
      shopName: shop.name,
      shopEmoji: shop.emoji,
      who: '',
      startsAt: b.startsAt,
      serviceNames: b.serviceIds.map((id) => serviceOf(shop, id)?.name ?? { en: id, de: id }),
      preview: b.goodwill.code,
      count: 0,
    });
  }

  // "You're usually due about now" — the customer's own rhythm, nobody else's.
  for (const d of rebookCadence(deviceId).slice(0, 2)) {
    const shop = shopById(d.shopId);
    if (!shop) continue;
    out.push({
      id: `due-${d.shopId}-${d.serviceId}-${d.personId ?? 'me'}-${isoDateOf(d.dueSince)}`,
      kind: 'rebook_due',
      at: d.dueSince,
      href: `/shops/${d.slug}/book?service=${d.serviceId}${d.staffId ? `&staff=${d.staffId}` : ''}${d.personId ? `&for=${d.personId}` : ''}`,
      shopId: shop.id,
      shopName: shop.name,
      shopEmoji: shop.emoji,
      who: d.personName ?? '',
      startsAt: null,
      serviceNames: [d.serviceName],
      preview: String(d.medianGapDays),
      count: 0,
    });
  }

  return out.sort(bySoonest);
}

/** The salon's side: messages from customers, bookings that just arrived. */
export function noticesForShop(shopId: string): AppNotice[] {
  const now = Date.now();
  const shop = shopById(shopId);
  if (!shop) return [];
  const out: AppNotice[] = [];

  for (const t of shopThreads(shopId)) {
    if (t.unread === 0 || !t.lastMessage) continue;
    out.push({
      id: `smsg-${shopId}-${t.customerKey}-${t.lastMessage.id}`,
      kind: 'message',
      at: t.lastMessage.at,
      href: `/dashboard/messages?customer=${encodeURIComponent(t.customerKey)}`,
      shopId,
      shopName: shop.name,
      shopEmoji: shop.emoji,
      who: t.customerName,
      startsAt: null,
      serviceNames: [],
      preview: t.lastMessage.text,
      count: t.unread,
    });
  }

  // Bookings customers made themselves in the last two days — the front desk
  // recorded its own walk-ins, it does not need telling about them.
  const cutoff = now - 2 * 864e5;
  for (const b of state.bookings.values()) {
    if (b.shopId !== shopId) continue;
    if (b.createdAt < cutoff) continue;
    if (b.deviceId.startsWith('shop:') || b.deviceId.startsWith('demo:')) continue;
    if (!['confirmed', 'pending_payment'].includes(b.status)) continue;
    out.push({
      id: `bknew-${b.id}`,
      kind: 'booking_new',
      at: b.createdAt,
      href: '/dashboard',
      shopId,
      shopName: shop.name,
      shopEmoji: shop.emoji,
      who: b.guestName || '',
      startsAt: b.startsAt,
      serviceNames: b.serviceIds.map((id) => serviceOf(shop, id)?.name ?? { en: id, de: id }),
      preview: '',
      count: 0,
    });
  }

  // Customers who moved their own appointment — the calendar already shows the
  // new time; this says it changed, which the calendar cannot.
  for (const b of state.bookings.values()) {
    if (b.shopId !== shopId || !b.movedAt || b.movedAt < cutoff) continue;
    out.push({
      id: `bkmv-${b.id}-${b.movedAt}`,
      kind: 'booking_moved',
      at: b.movedAt,
      href: '/dashboard',
      shopId,
      shopName: shop.name,
      shopEmoji: shop.emoji,
      who: b.guestName || '',
      startsAt: b.startsAt,
      serviceNames: b.serviceIds.map((id) => serviceOf(shop, id)?.name ?? { en: id, de: id }),
      // the time it used to be, so the desk knows what just freed up
      preview: b.movedFromStartsAt ? String(b.movedFromStartsAt) : '',
      count: 0,
    });
  }

  // The morning digest: the day at a glance, once, when the doors open.
  {
    const today = todayIso();
    const dStart = dayStart(today);
    const todays = [...state.bookings.values()]
      .filter((b) => b.shopId === shopId && b.startsAt >= dStart && b.startsAt < dStart + 24 * 60 * MIN)
      .filter((b) => ['confirmed', 'completed'].includes(b.status))
      .sort((a, b) => a.startsAt - b.startsAt);
    if (todays.length > 0) {
      out.push({
        id: `digest-${shopId}-${today}`,
        kind: 'digest',
        at: dStart + 7 * 36e5,
        href: '/dashboard',
        shopId,
        shopName: shop.name,
        shopEmoji: shop.emoji,
        who: '',
        startsAt: todays[0].startsAt,
        serviceNames: [],
        preview: String(todays.length),
        count: todays.length,
      });
    }
  }

  // Time off somebody on the team is waiting to hear about.
  for (const st of effectiveStaff(shopId)) {
    for (const a of state.absences.get(st.id) ?? []) {
      if (a.status !== 'pending' || !a.requestedAt) continue;
      out.push({
        id: `toff-${a.id}`,
        kind: 'timeoff',
        at: a.requestedAt,
        href: '/dashboard/hr', // the Approve button lives in the HR panel

        shopId,
        shopName: shop.name,
        shopEmoji: shop.emoji,
        who: st.name,
        startsAt: null,
        serviceNames: [],
        preview: `${a.from}→${a.to}`,
        count: 0,
      });
    }
  }

  return out.sort(bySoonest);
}

export function setCustomerNote(shopId: string, key: string, note: string): void {
  const id = `${shopId}:${key}`;
  if (note.trim()) state.customerNotes.set(id, note.trim());
  else state.customerNotes.delete(id);
  persist();
}

// --- revenue report --------------------------------------------------------

export interface RevenueReport {
  from: string;
  to: string;
  days: Array<{ iso: string; revenueCents: number; bookingCount: number }>;
  totalCents: number;
  bookingCount: number;
  avgTicketCents: number;
  bestDay: { iso: string; revenueCents: number } | null;
  /** revenue not tied to an online booking — walk-ins and counter sales */
  walkInCents: number;
  byService: Array<{ id: string; name: { en: string; de: string }; emoji: string; count: number; revenueCents: number }>;
  byStaff: Array<{ id: string; name: string; count: number; revenueCents: number }>;
  /** how customers chose to pay — bookings with no online payment settle at the salon */
  byMethod: Array<{ method: PaymentMethod; count: number; revenueCents: number }>;
  /** cash functions off: what was not paid online and belongs in the salon's own till; null = part of byMethod */
  ownTill: { count: number; revenueCents: number } | null;
}

/**
 * Money over an arbitrary range, plus where it came from.
 *
 * The per-day figure keeps the same walk-in baseline the Today chart has always
 * shown, so the two screens never contradict each other; that part is reported
 * separately as `walkInCents` so the breakdowns still add up to the total.
 * A booking counts on the day it starts, in shop time.
 */
// --- shop calendar over a range --------------------------------------------

export interface CalendarAppointment {
  id: string;
  reference: string;
  startsAt: number;
  endsAt: number;
  guestName: string;
  guestPhone: string;
  guestNote: string;
  customerKey: string;
  serviceIds: string[];
  serviceNames: string[];
  staffId: string;
  staffName: string;
  status: BookingStatus;
  totalCents: number;
  /** what has actually been paid so far, and how the online part was settled */
  paidCents: number;
  payMethod: string | null;
  /** what the customer showed the stylist, and what was sold with the visit —
   *  without these the calendar's appointment dialog opened with a type that
   *  looked complete but was always empty, whatever the booking actually had */
  refPhotos: Array<{ id: string; dataUrl: string; caption: string }>;
  retail: Array<{ itemId: string; name: string; priceCents: number; qty: number }>;
}

export interface CalendarDay {
  iso: string;
  closed: boolean;
  /** how many stylists are rostered at all — 0 means nobody is in */
  staffOn: number;
  occupancyPct: number;
  bookingCount: number;
  revenueCents: number;
  appointments: CalendarAppointment[];
}

/**
 * The shop's diary over a range, one entry per day.
 *
 * The day view answers "what is happening now"; a week or a month answers
 * "where are the holes" — which is the question you ask when deciding whether
 * to run an offer, roster someone off, or take a holiday yourself. Same
 * bookings, different unit of time.
 */
export function shopCalendar(shopId: string, fromIso: string, toIso: string): CalendarDay[] {
  const shop = shopById(shopId);
  if (!shop) return [];
  const now = Date.now();
  const staff = effectiveStaff(shopId);

  const dates: string[] = [];
  for (let iso = fromIso; iso <= toIso && dates.length < 62; iso = addDays(iso, 1)) dates.push(iso);

  return dates.map((iso) => {
    const start = dayStart(iso);
    const end = start + 24 * 60 * MIN;
    const appointments: CalendarAppointment[] = [];
    let revenueCents = 0;

    for (const b of state.bookings.values()) {
      if (b.shopId !== shopId) continue;
      if (b.startsAt < start || b.startsAt >= end) continue;
      if (b.status === 'hold') continue;
      if (b.status === 'pending_payment' && (b.holdExpiresAt ?? 0) < now) continue; // dead hold
      appointments.push({
        id: b.id,
        reference: b.reference,
        startsAt: b.startsAt,
        endsAt: b.endsAt,
        guestName: b.guestName,
        guestPhone: b.guestPhone ?? '',
        guestNote: b.guestNote ?? '',
        customerKey: customerKeyOf(b),
        serviceIds: b.serviceIds,
        serviceNames: b.serviceIds.map((id) => serviceOf(shop, id)?.name.en ?? id),
        staffId: b.staffId,
        staffName: staff.find((s) => s.id === b.staffId)?.name ?? '—',
        status: b.status,
        totalCents: b.quote.totalCents,
        paidCents: b.paidCents,
        payMethod: b.payment?.method ?? null,
        refPhotos: b.refPhotos ?? [],
        retail: b.retail ?? [],
      });
      if (['confirmed', 'completed'].includes(b.status)) revenueCents += b.quote.totalCents;
    }
    appointments.sort((a, b) => a.startsAt - b.startsAt);

    const closed = isShopClosed(shopId, iso);
    const staffOn = closed ? 0 : staff.filter((s) => staffWindows(shop, s.id, iso).length > 0).length;

    return {
      iso,
      closed,
      staffOn,
      occupancyPct: staffOn === 0 ? 0 : occupancyPct(shop, iso, now),
      bookingCount: appointments.filter((a) => !a.status.startsWith('cancelled')).length,
      revenueCents,
      appointments,
    };
  });
}

export function revenueReport(shopId: string, fromIso: string, toIso: string): RevenueReport {
  const shop = shopById(shopId);
  const empty: RevenueReport = {
    from: fromIso,
    to: toIso,
    days: [],
    totalCents: 0,
    bookingCount: 0,
    avgTicketCents: 0,
    bestDay: null,
    walkInCents: 0,
    byService: [],
    byStaff: [],
    byMethod: [],
    ownTill: null,
  };
  if (!shop) return empty;

  const dates: string[] = [];
  for (let iso = fromIso; iso <= toIso && dates.length < 400; iso = addDays(iso, 1)) dates.push(iso);
  if (dates.length === 0) return empty;

  const today = todayIso();
  const staffNames = new Map(effectiveStaff(shopId).map((s) => [s.id, s.name]));
  const byService = new Map<string, { count: number; revenueCents: number }>();
  const byStaff = new Map<string, { count: number; revenueCents: number }>();
  const byMethod = new Map<PaymentMethod, { count: number; revenueCents: number }>();
  const ownTill = cashFunctionsOn(shopId) ? null : { count: 0, revenueCents: 0 };

  let walkInCents = 0;
  let bookedCents = 0;
  let bookingCount = 0;

  const days = dates.map((iso) => {
    const start = dayStart(iso);
    const end = start + 24 * 60 * MIN;
    let dayCents = 0;
    let dayCount = 0;
    for (const b of state.bookings.values()) {
      if (b.shopId !== shopId) continue;
      if (!['confirmed', 'completed'].includes(b.status)) continue;
      if (b.startsAt < start || b.startsAt >= end) continue;
      dayCents += b.quote.totalCents;
      dayCount += 1;
      const staff = byStaff.get(b.staffId) ?? { count: 0, revenueCents: 0 };
      byStaff.set(b.staffId, { count: staff.count + 1, revenueCents: staff.revenueCents + b.quote.totalCents });
      const method = b.payment?.method ?? 'at_salon';
      const viaMethod = ownTill ? onlinePartCents(b) : b.quote.totalCents;
      if (ownTill && viaMethod < b.quote.totalCents) {
        ownTill.count += 1;
        ownTill.revenueCents += b.quote.totalCents - viaMethod;
      }
      if (!ownTill || viaMethod > 0) {
        const pm = byMethod.get(method) ?? { count: 0, revenueCents: 0 };
        byMethod.set(method, { count: pm.count + 1, revenueCents: pm.revenueCents + viaMethod });
      }
      // A basket's total is split across its services by list price, so a
      // two-service booking doesn't credit both with the whole ticket.
      const prices = b.serviceIds.map((id) => serviceOf(shop, id)?.basePriceCents ?? 0);
      const sum = prices.reduce((a, p) => a + p, 0);
      b.serviceIds.forEach((id, i) => {
        const share = sum > 0 ? Math.round((prices[i] / sum) * b.quote.totalCents) : Math.round(b.quote.totalCents / b.serviceIds.length);
        const cur = byService.get(id) ?? { count: 0, revenueCents: 0 };
        byService.set(id, { count: cur.count + 1, revenueCents: cur.revenueCents + share });
      });
    }
    // Same deterministic walk-in baseline the Today chart uses — but only for
    // days that have actually happened. A range reaching into the future is an
    // order book, and nobody has walked in yet.
    const noise = iso <= today ? (hash(`${shopId}:${iso}:rev`) % 40_000) + 25_000 : 0;
    walkInCents += noise;
    bookedCents += dayCents;
    bookingCount += dayCount;
    return { iso, revenueCents: dayCents + noise, bookingCount: dayCount };
  });

  const totalCents = bookedCents + walkInCents;
  const bestDay = days.reduce<{ iso: string; revenueCents: number } | null>(
    (best, d) => (best === null || d.revenueCents > best.revenueCents ? { iso: d.iso, revenueCents: d.revenueCents } : best),
    null,
  );

  return {
    from: fromIso,
    to: toIso,
    days,
    totalCents,
    bookingCount,
    avgTicketCents: bookingCount > 0 ? Math.round(bookedCents / bookingCount) : 0,
    bestDay,
    walkInCents,
    byService: [...byService.entries()]
      .map(([id, v]) => {
        const svc = serviceOf(shop, id);
        return { id, name: svc?.name ?? { en: id, de: id }, emoji: svc?.emoji ?? '✨', ...v };
      })
      .sort((a, b) => b.revenueCents - a.revenueCents),
    byStaff: [...byStaff.entries()]
      .map(([id, v]) => ({ id, name: staffNames.get(id) ?? '—', ...v }))
      .sort((a, b) => b.revenueCents - a.revenueCents),
    byMethod: [...byMethod.entries()]
      .map(([method, v]) => ({ method, ...v }))
      .sort((a, b) => b.revenueCents - a.revenueCents),
    ownTill,
  };
}

// --- daily closing (Tagesabschluss / Z-Bericht) ----------------------------

/**
 * One day's money, closed out the way a German till expects it: what was
 * earned, the VAT inside it, tips (staff money, outside the taxable total),
 * cancellation fees kept, refunds issued, and the split by payment method.
 * Everything is derived from the bookings of that day — no stored copy that
 * could drift from the calendar it summarizes.
 */
export interface DayCloseReport {
  iso: string;
  shopName: string;
  shopAddress: string;
  generatedAt: number;
  completedCount: number;
  noShowCount: number;
  cancelledCount: number;
  /** completed appointments' service revenue, gross */
  grossCents: number;
  vatCents: number;
  tipsCents: number;
  /** the shop's half of the late-cancellation and no-show fees that were really paid */
  feesCents: number;
  refundedCents: number;
  byMethod: Array<{ method: PaymentMethod; count: number; cents: number }>;
  /** cash functions off: byMethod holds only what was paid online, this the rest (without tips); null = cash is recorded here */
  ownTillCents: number | null;
  /** all checklists ticked off? null = the shop has none configured */
  checklistsComplete: boolean | null;
}

export function dayCloseReport(shopId: string, isoDate: string): DayCloseReport {
  const shop = shopById(shopId);
  const report: DayCloseReport = {
    iso: isoDate,
    shopName: shop?.name ?? '',
    shopAddress: shop?.address ?? '',
    generatedAt: Date.now(),
    completedCount: 0,
    noShowCount: 0,
    cancelledCount: 0,
    grossCents: 0,
    vatCents: 0,
    tipsCents: 0,
    feesCents: 0,
    refundedCents: 0,
    byMethod: [],
    ownTillCents: cashFunctionsOn(shopId) ? null : 0,
    checklistsComplete: null,
  };
  if (!shop) return report;
  // Only daily routines close a day — a weekly deep-clean ticked on Monday
  // must not flag Tuesday's Tagesabschluss as incomplete.
  const completion = checklistCompletion(shopId, isoDate).filter((c) => c.template.kind !== 'weekly');
  if (completion.length > 0) report.checklistsComplete = completion.every((c) => c.done === c.total);
  const start = dayStart(isoDate);
  const end = start + 24 * 60 * MIN;
  const byMethod = new Map<PaymentMethod, { count: number; cents: number }>();

  for (const b of state.bookings.values()) {
    if (b.shopId !== shopId || b.startsAt < start || b.startsAt >= end) continue;
    if (b.status === 'completed') {
      report.completedCount += 1;
      report.grossCents += b.quote.totalCents;
      report.vatCents += b.quote.vatCents;
      report.tipsCents += b.tipCents ?? 0;
      const method = b.payment?.method ?? 'at_salon';
      let cents = b.quote.totalCents + (b.tipCents ?? 0);
      if (report.ownTillCents !== null) {
        cents = onlinePartCents(b);
        report.ownTillCents += b.quote.totalCents - cents;
        if (cents === 0) continue;
      }
      const row = byMethod.get(method) ?? { count: 0, cents: 0 };
      byMethod.set(method, { count: row.count + 1, cents: row.cents + cents });
    } else if (b.status === 'no_show') {
      report.noShowCount += 1;
      report.feesCents += salonFeeCents(b);
    } else if (b.status === 'cancelled_by_customer' || b.status === 'cancelled_by_shop') {
      report.cancelledCount += 1;
      report.feesCents += salonFeeCents(b);
      report.refundedCents += b.refundedCents ?? 0;
    }
  }

  report.byMethod = [...byMethod.entries()]
    .map(([method, v]) => ({ method, ...v }))
    .sort((a, b) => b.cents - a.cents);
  return report;
}

// --- booking ledger (the accountant's view) ---------------------------------

/**
 * One row per money-relevant booking in a range — what a tax adviser wants
 * to ingest, not a chart. Completed visits carry their revenue; no-shows and
 * cancellations carry the shop's half of the fee and the refund issued. Derived live, like
 * every report here.
 */
export interface LedgerRow {
  iso: string;
  time: string; // HH:MM Berlin wall clock
  reference: string;
  status: BookingStatus;
  guestName: string;
  services: string; // English names joined — stable identifiers for a ledger
  staffName: string;
  netCents: number;
  vatCents: number;
  grossCents: number;
  tipCents: number;
  feeCents: number;
  refundedCents: number;
  paymentLabel: string; // masked method or "at salon"
  /** whose customer: the business's own (never commission) or brought by StyleNow */
  origin: 'own' | 'stylenow';
  /** StyleNow's share of this visit (commission + its Prime half); 0 for own customers and in the free months */
  commissionCents: number;
}

export function bookingLedger(shopId: string, fromIso: string, toIso: string): LedgerRow[] {
  const shop = shopById(shopId);
  if (!shop) return [];
  const start = dayStart(fromIso);
  const end = dayStart(toIso) + 24 * 60 * MIN;
  const staffNames = new Map(effectiveStaff(shopId).map((s) => [s.id, s.name]));
  const out: LedgerRow[] = [];

  for (const b of state.bookings.values()) {
    if (b.shopId !== shopId || b.startsAt < start || b.startsAt >= end) continue;
    if (!['completed', 'no_show', 'cancelled_by_customer', 'cancelled_by_shop'].includes(b.status)) continue;
    const completed = b.status === 'completed';
    const minutes = minuteOfDay(b.startsAt);
    out.push({
      iso: isoDateOf(b.startsAt),
      time: `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`,
      reference: b.reference,
      status: b.status,
      guestName: b.guestName,
      services: b.serviceIds.map((id) => serviceOf(shop, id)?.name.en ?? id).join(' + '),
      staffName: staffNames.get(b.staffId) ?? '—',
      netCents: completed ? b.quote.totalCents - b.quote.vatCents : 0,
      vatCents: completed ? b.quote.vatCents : 0,
      grossCents: completed ? b.quote.totalCents : 0,
      tipCents: completed ? (b.tipCents ?? 0) : 0,
      feeCents: salonFeeCents(b),
      refundedCents: b.refundedCents ?? 0,
      paymentLabel: b.payment?.label ?? '',
      origin: isOwnBooking(b) ? 'own' : 'stylenow',
      commissionCents: completed ? (b.commission?.shareCents ?? platformShareCents(b)) : 0,
    });
  }

  return out.sort((a, b) => (a.iso === b.iso ? a.time.localeCompare(b.time) : a.iso.localeCompare(b.iso)));
}

// --- ten-features batch: memo, late, forecast, trust, referral, quiet, banner --

/** The customer's private note-to-self on a past visit ("ask for the 7.1"). */
export function setCustomerMemo(bookingId: string, deviceId: string, text: string): void {
  const b = state.bookings.get(bookingId);
  if (!b || b.deviceId !== deviceId) throw new Error('not_yours');
  const memo = text.trim().slice(0, 200);
  b.customerMemo = memo || undefined;
  persist();
}

/** A customer writing to the shop from one of their own bookings. */
export function sendBookingMessage(bookingId: string, deviceId: string, text: string): Message | null {
  const b = state.bookings.get(bookingId);
  if (!b || b.deviceId !== deviceId) throw new Error('not_yours');
  return sendMessage(b.shopId, customerKeyOf(b), 'customer', text);
}

/**
 * 0–100 per day, or -1 for a day that cannot be booked at all — a closure, or
 * simply nobody rostered that weekday. The heat behind every calendar cell.
 */
export function dayLoadRange(shopId: string, fromIso: string, count: number): Array<{ iso: string; pct: number }> {
  const shop = shopById(shopId);
  if (!shop) return [];
  const now = Date.now();
  const team = effectiveStaff(shopId);
  return Array.from({ length: Math.min(count, 92) }, (_, i) => {
    const iso = addDays(fromIso, i);
    const dow = isoDow(dayStart(iso));
    const rostered = team.some((st) => (st.shifts[dow] ?? []).length > 0);
    const closed = !rostered || isShopClosed(shopId, iso);
    return { iso, pct: closed ? -1 : occupancyPct(shop, iso, now) };
  });
}

/** 0–100 per day for the next week — the demand curve customers can plan by. */
export function dayLoadForecast(shopId: string, days = 7): Array<{ iso: string; pct: number }> {
  return dayLoadRange(shopId, todayIso(), days);
}

/** Numbers a sceptical customer can check: all derived, none editable. */
export function shopTrust(shopId: string): {
  completed90: number;
  repeatPct: number | null;
  avgRating: number | null;
  reviewCount: number;
  /** shop-side cancellations of the last 90 days — the customer's risk */
  shopCancels90: number;
  /** same-day/late shop-side moves of the last 90 days */
  lateMoves90: number;
} {
  const now = Date.now();
  const cutoff = now - 90 * 864e5;
  let completed90 = 0;
  let shopCancels90 = 0;
  let lateMoves90 = 0;
  const visitsByCustomer = new Map<string, number>();
  let ratingSum = 0;
  let reviewCount = 0;
  for (const b of state.bookings.values()) {
    if (b.shopId !== shopId) continue;
    if (b.startsAt >= cutoff) {
      if (b.status === 'cancelled_by_shop') shopCancels90 += 1;
      // notice is measured against the slot that was lost, not the new one
      const ruined = b.movedFromStartsAt ?? b.startsAt;
      if (b.shopMovedAt && ruined - b.shopMovedAt < GOODWILL_NOTICE_HOURS * 36e5) lateMoves90 += 1;
    }
    if (b.status !== 'completed') continue;
    if (b.startsAt >= cutoff) completed90 += 1;
    const key = customerKeyOf(b);
    visitsByCustomer.set(key, (visitsByCustomer.get(key) ?? 0) + 1);
    if (b.review) {
      ratingSum += b.review.rating;
      reviewCount += 1;
    }
  }
  const customers = visitsByCustomer.size;
  const repeats = [...visitsByCustomer.values()].filter((n) => n >= 2).length;
  return {
    completed90,
    repeatPct: customers >= 5 ? Math.round((repeats / customers) * 100) : null,
    avgRating: reviewCount > 0 ? Math.round((ratingSum / reviewCount) * 10) / 10 : null,
    reviewCount,
    shopCancels90,
    lateMoves90,
  };
}

/** The emptiest open day-parts of the last 30 days — where a Saver rule earns. */
export function quietWindows(
  shopId: string,
): Array<{ dow: number; part: 'morning' | 'afternoon' | 'evening'; count: number }> {
  const shop = shopById(shopId);
  if (!shop) return [];
  const now = Date.now();
  const cutoff = now - 30 * 864e5;
  const PARTS = { morning: [0, 12 * 60], afternoon: [12 * 60, 17 * 60], evening: [17 * 60, 24 * 60] } as const;
  const team = effectiveStaff(shopId);
  const counts = new Map<string, number>();
  // only day-parts the shop is actually open can be "quiet"
  for (let dow = 1; dow <= 7; dow++) {
    for (const part of ['morning', 'afternoon', 'evening'] as const) {
      const [a, z] = PARTS[part];
      const open = team.some((st) => (st.shifts[dow] ?? []).some((w) => w.startMin < z && w.endMin > a));
      if (open) counts.set(`${dow}:${part}`, 0);
    }
  }
  for (const b of state.bookings.values()) {
    if (b.shopId !== shopId || b.startsAt < cutoff || b.startsAt > now) continue;
    if (!['confirmed', 'completed'].includes(b.status)) continue;
    const dow = isoDow(b.startsAt);
    const minute = minuteOfDay(b.startsAt);
    const part = minute < 12 * 60 ? 'morning' : minute < 17 * 60 ? 'afternoon' : 'evening';
    const key = `${dow}:${part}`;
    if (counts.has(key)) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([k, count]) => {
      const [dow, part] = k.split(':');
      return { dow: Number(dow), part: part as 'morning' | 'afternoon' | 'evening', count };
    })
    .sort((a, b) => a.count - b.count);
}

// --- referrals: invite friends, rise in level ---------------------------------
//
// No money changes hands. A friend's first COMPLETED visit counts for the
// inviter, and enough of them raise the inviter's level — Silver, Gold,
// Platinum, Diamond — with perks that cost the salons nothing.

/** Deterministic per device, registered on first ask so checkout can find it. */
export function myReferralCode(deviceId: string): string {
  const h = hash(`ref:${deviceId}`);
  let code = 'REF-';
  for (let i = 0; i < 4; i++) code += GIFT_ALPHABET[Math.floor(h / 31 ** i) % GIFT_ALPHABET.length];
  const owner = state.referralCodes.get(code);
  if (owner !== deviceId) {
    state.referralCodes.set(code, deviceId);
    persist();
  }
  return code;
}

function deviceUsedReferral(deviceId: string): boolean {
  const now = Date.now();
  for (const b of state.bookings.values()) {
    if (b.deviceId !== deviceId || !(b.referredBy || b.voucherCode?.startsWith('REF-'))) continue;
    if (['confirmed', 'completed'].includes(b.status)) return true;
    if (b.status === 'pending_payment' && (b.holdExpiresAt ?? 0) >= now) return true;
  }
  return false;
}

/** Once per device, never on your own code — the checkout's extra referral gate. */
export function referralUsable(code: string, deviceId: string): boolean {
  const owner = state.referralCodes.get(code.trim().toUpperCase());
  if (!owner) return false;
  return owner !== deviceId && !deviceUsedReferral(deviceId);
}

// --- shop announcements ------------------------------------------------------

export function shopAnnouncement(shopId: string): string {
  return state.announcements.get(shopId) ?? '';
}

export function setShopAnnouncement(shopId: string, text: string): void {
  const clean = text.trim().slice(0, 140);
  if (clean) state.announcements.set(shopId, clean);
  else state.announcements.delete(shopId);
  persist();
}

// --- the Stempelkarte: ten visits in six months, the next one is free --------

export const STAMP_WINDOW_DAYS = 183; // a rolling six months
export const STAMP_DEFAULT_REQUIRED = 10;

export interface StampStatus {
  enabled: boolean;
  required: number;
  /** completed visits in the window that were not themselves free */
  stamps: number;
  /** free visits taken in the window (live holds count — no double-spending) */
  redeemed: number;
  rewardsAvailable: number;
}

function stampSettingsOf(shopId: string): { enabled: boolean; required: number } {
  // On by default: a demo loyalty card nobody can see teaches nothing. The
  // salon manages it — off switch and the required count live on the Shop tab.
  return state.stampSettings.get(shopId) ?? { enabled: true, required: STAMP_DEFAULT_REQUIRED };
}

export function setStampSettings(shopId: string, settings: { enabled: boolean; required: number }): void {
  const required = Math.min(Math.max(Math.round(settings.required), 3), 20);
  state.stampSettings.set(shopId, { enabled: Boolean(settings.enabled), required });
  persist();
}

/**
 * Everything derived, nothing stored: stamps are completed visits of the last
 * six months, rewards are stamps ÷ required minus free visits already taken.
 * A cancelled free visit therefore hands the reward back by itself, and a
 * stamp older than the window simply stops counting.
 */
export function stampStatus(shopId: string, deviceId: string): StampStatus {
  const cfg = stampSettingsOf(shopId);
  const now = Date.now();
  const windowStart = now - STAMP_WINDOW_DAYS * 864e5;
  let stamps = 0;
  let redeemed = 0;
  for (const b of state.bookings.values()) {
    if (b.shopId !== shopId || b.deviceId !== deviceId || b.startsAt < windowStart) continue;
    if (b.stampFree) {
      // live holds already reserve the reward, or two tabs could spend one twice
      const live =
        ['confirmed', 'completed'].includes(b.status) ||
        (b.status === 'pending_payment' && (b.holdExpiresAt ?? 0) >= now);
      if (live) redeemed += 1;
    } else if (b.status === 'completed') {
      stamps += 1;
    }
  }
  return {
    enabled: cfg.enabled,
    required: cfg.required,
    stamps,
    redeemed,
    rewardsAvailable: Math.max(Math.floor(stamps / cfg.required) - redeemed, 0),
  };
}

/** Every shop where this device has stamps or rewards — the wallet view. */
export function myStampCards(deviceId: string): Array<
  StampStatus & { shopId: string; shopName: string; shopEmoji: string; shopSlug: string }
> {
  const out: Array<StampStatus & { shopId: string; shopName: string; shopEmoji: string; shopSlug: string }> = [];
  for (const shop of allShops()) {
    const st = stampStatus(shop.id, deviceId);
    if (!st.enabled || (st.stamps === 0 && st.rewardsAvailable === 0)) continue;
    out.push({ ...st, shopId: shop.id, shopName: shop.name, shopEmoji: shop.emoji, shopSlug: shop.slug });
  }
  return out.sort((a, b) => b.stamps - a.stamps);
}

// --- twenty-features batch: VIPs, goals, digest, counter gift sale ----------

export function toggleVip(shopId: string, customerKey: string): boolean {
  const list = state.vips.get(shopId) ?? [];
  const on = list.includes(customerKey);
  state.vips.set(shopId, on ? list.filter((k) => k !== customerKey) : [...list, customerKey]);
  persist();
  return !on;
}

export function shopGoal(shopId: string): number {
  return state.goals.get(shopId) ?? 0;
}

export function setShopGoal(shopId: string, cents: number): void {
  const clean = Math.max(0, Math.min(Math.round(cents), 100_000_00));
  if (clean > 0) state.goals.set(shopId, clean);
  else state.goals.delete(shopId);
  persist();
}

/** The counter sale: a walk-in buys a Gutschein, paid at the till. */
export function sellGiftCardAtCounter(shopId: string, amountCents: number, toName?: string): GiftCard {
  return buyGiftCard(
    shopId,
    `shop:${shopId}`,
    amountCents,
    { toName },
    { method: 'at_salon', label: 'At the salon' },
  );
}

// --- roster calendar -------------------------------------------------------

/**
 * What one person's one day looks like, in the order the shop cares about:
 * a shop closure beats an absence beats the roster.
 */
export type RosterState = 'closed' | 'absent' | 'working' | 'off';

export interface RosterDay {
  iso: string;
  state: RosterState;
  /** the absence covering this day, so a click can remove exactly that one */
  absenceId?: string;
  kind?: AbsenceKind;
  note?: string;
  /** rostered minutes for the weekday, kept even when absent — that is the
   *  cover the shop has to find */
  scheduledMin: number;
  bookedMin: number;
  bookingCount: number;
}

export interface RosterRow {
  staffId: string;
  name: string;
  role: { en: string; de: string };
  tier: 'senior' | 'stylist';
  locationId: string | null;
  days: RosterDay[];
  /** working days in the range, and how many of them are lost to absence */
  workingDays: number;
  absentDays: number;
}

export interface RosterCalendar {
  dates: string[];
  rows: RosterRow[];
  closures: ShopClosure[];
}

/**
 * The team's plan as a grid: one row per person, one column per day.
 *
 * A list of absences answers "when is Lena away"; this answers the question a
 * shop actually asks — "who is covering Thursday" — which you cannot see by
 * reading per-person cards one after another.
 */
export function rosterCalendar(shopId: string, fromIso: string, toIso: string): RosterCalendar {
  const shop = shopById(shopId);
  if (!shop) return { dates: [], rows: [], closures: [] };

  const dates: string[] = [];
  for (let iso = fromIso; iso <= toIso && dates.length < 120; iso = addDays(iso, 1)) dates.push(iso);

  const rows = effectiveStaff(shopId).map((st) => {
    let workingDays = 0;
    let absentDays = 0;

    const days = dates.map<RosterDay>((iso) => {
      const start = dayStart(iso);
      const end = start + 24 * 60 * MIN;
      const dow = isoDow(start + 12 * 60 * MIN);
      const shifts = st.shifts[dow] ?? [];
      const scheduledMin = shifts.reduce((sum, w) => sum + (w.endMin - w.startMin), 0);

      let bookedMin = 0;
      let bookingCount = 0;
      for (const b of state.bookings.values()) {
        if (b.shopId !== shopId || b.staffId !== st.id) continue;
        if (!['confirmed', 'completed'].includes(b.status)) continue;
        if (b.startsAt < start || b.startsAt >= end) continue;
        bookedMin += (b.endsAt - b.startsAt) / MIN;
        bookingCount += 1;
      }

      // Pending requests are questions, not absences: the calendar must agree
      // with availability, which keeps selling these days until approval.
      const absence = (state.absences.get(st.id) ?? []).find(
        (a) => a.status !== 'pending' && iso >= a.from && iso <= a.to,
      );
      let stateOfDay: RosterState;
      if (isShopClosed(shopId, iso)) stateOfDay = 'closed';
      else if (absence) stateOfDay = 'absent';
      else if (scheduledMin > 0) stateOfDay = 'working';
      else stateOfDay = 'off';

      if (stateOfDay === 'working') workingDays += 1;
      // Only count an absence against a day the person would have worked.
      if (stateOfDay === 'absent' && scheduledMin > 0) absentDays += 1;

      return {
        iso,
        state: stateOfDay,
        absenceId: absence?.id,
        kind: absence?.kind,
        note: absence?.note,
        scheduledMin,
        bookedMin: Math.round(bookedMin),
        bookingCount,
      };
    });

    return {
      staffId: st.id,
      name: st.name,
      role: st.role,
      tier: st.tier,
      locationId: st.locationId ?? null,
      days,
      workingDays,
      absentDays,
    };
  });

  return {
    dates,
    rows,
    closures: shopClosures(shopId).filter((c) => c.to >= fromIso && c.from <= toIso),
  };
}

export function hrOverview(shopId: string, fromIso: string, toIso: string): HrRow[] {
  const shop = shopById(shopId);
  if (!shop) return [];
  const rangeStart = dayStart(fromIso);
  const rangeEnd = dayStart(toIso) + 24 * 60 * MIN;

  // Every ISO date in the range, so rosters and absences are counted per day.
  const dates: string[] = [];
  for (let iso = fromIso; iso <= toIso; iso = addDays(iso, 1)) dates.push(iso);

  return effectiveStaff(shopId).map((st) => {
    let scheduledMin = 0;
    let absentDays = 0;
    for (const iso of dates) {
      if (isAbsent(st.id, iso)) {
        // Only count it as an absence day if the person would have worked.
        const dow = isoDow(dayStart(iso) + 12 * 60 * MIN);
        if ((st.shifts[dow] ?? []).length) absentDays += 1;
        continue;
      }
      for (const w of staffWindows(shop, st.id, iso)) scheduledMin += (w.end - w.start) / MIN;
    }

    let bookedMin = 0;
    let bookingCount = 0;
    let revenueCents = 0;
    for (const b of state.bookings.values()) {
      if (b.shopId !== shopId || b.staffId !== st.id) continue;
      if (!['confirmed', 'completed'].includes(b.status)) continue;
      if (b.startsAt < rangeStart || b.startsAt >= rangeEnd) continue;
      bookedMin += (b.endsAt - b.startsAt) / MIN;
      bookingCount += 1;
      revenueCents += b.quote.totalCents;
    }

    return {
      staffId: st.id,
      name: st.name,
      role: st.role,
      tier: st.tier,
      email: st.email ?? '',
      phone: st.phone ?? '',
      employedSince: st.employedSince ?? '',
      weeklyHours: st.weeklyHours ?? 0,
      locationId: st.locationId ?? null,
      notes: st.notes ?? '',
      absences: absencesFor(st.id),
      scheduledMin: Math.round(scheduledMin),
      bookedMin: Math.round(bookedMin),
      bookingCount,
      revenueCents,
      utilisationPct: scheduledMin > 0 ? Math.round((bookedMin / scheduledMin) * 100) : 0,
      absentDays,
    };
  });
}

// ---------------------------------------------------------------------------
// partner (shop) registration applications
// ---------------------------------------------------------------------------

export function submitShopApplication(deviceId: string, data: Record<string, unknown>): ShopApplication {
  const app: ShopApplication = {
    id: `app-${state.seq++}-${Date.now().toString(36)}`,
    deviceId,
    status: 'pending',
    data,
    createdAt: Date.now(),
  };
  state.applications.set(app.id, app);
  // While the platform does not review sign-ups, a complete application is
  // a live salon the moment it arrives.
  if (!state.platform.requireApproval) {
    try {
      approveApplication(app.id);
    } catch {
      // not publishable as sent (no bookable service) — it waits for review
    }
  }
  // Signed up through an invite link: the sales lead is won.
  const lead = typeof data.leadId === 'string' ? state.leads.get(data.leadId) : undefined;
  if (lead) {
    lead.status = 'signed_up';
    lead.shopId = app.shopId;
    lead.updatedAt = Date.now();
  }
  persist();
  return app;
}

export interface PlatformSettings {
  requireApproval: boolean;
  ownCustomersFree: boolean;
  /** may German salons record cash? Off until a certified till (TSE) question is settled */
  germanCash: boolean;
  /** first day (YYYY-MM-DD) on which a commission can apply; null = StyleNow is free for businesses */
  commissionFrom: string | null;
  /** do customers StyleNow brought pay a fee per booking? */
  bookingFeeOn: boolean;
  /** the amount, kept while the switch is off */
  bookingFeeCents: number;
}

export function platformSettings(): PlatformSettings {
  return { ...state.platform };
}

export function setRequireApproval(on: boolean): void {
  state.platform = { ...state.platform, requireApproval: on };
  persist();
}

export function allApplications(): ShopApplication[] {
  return [...state.applications.values()].sort((a, b) => b.createdAt - a.createdAt);
}

/** Publish the salon an application describes; its applicant becomes the owner. */
export function approveApplication(id: string): ShopApplication {
  const app = state.applications.get(id);
  if (!app) throw new Error('not_found');
  if (app.status === 'approved') return app;
  const shop = shopFromApplication(app);
  state.registeredShops.set(shop.id, shop);
  if (!state.shopLiveSince.has(shop.id)) state.shopLiveSince.set(shop.id, todayIso());
  const ownerKey = typeof app.data.ownerKey === 'string' && app.data.ownerKey ? app.data.ownerKey : app.deviceId;
  if (!state.shopOwners.has(shop.id)) state.shopOwners.set(shop.id, ownerKey);
  app.status = 'approved';
  app.shopId = shop.id;
  app.decidedAt = Date.now();
  delete app.rejectReason;
  creditSalonReferral(app, shop.id, ownerKey);
  creditBusinessInvite(app, shop.id, ownerKey);
  persist();
  return app;
}

export function rejectApplication(id: string, reason: string): ShopApplication {
  const app = state.applications.get(id);
  if (!app) throw new Error('not_found');
  if (app.status === 'approved') throw new Error('already_live');
  app.status = 'rejected';
  app.rejectReason = reason.trim().slice(0, 500);
  app.decidedAt = Date.now();
  persist();
  return app;
}

/** Platform switch: do a business's own customers stay commission-free however they book later? */
export function setOwnCustomersFree(on: boolean): void {
  state.platform = { ...state.platform, ownCustomersFree: on };
  persist();
}

/** Platform switch: the cash functions of German salons (see cashFunctionsOn). */
export function setGermanCash(on: boolean): void {
  state.platform = { ...state.platform, germanCash: on };
  persist();
}

/** Platform switch and amount: the customer's booking fee. Only new bookings see a change. */
export function setBookingFee(patch: { on?: boolean; cents?: number }): void {
  if (patch.cents !== undefined && !bookingFeeOk(patch.cents)) throw new Error('bad_amount');
  state.platform = { ...state.platform, bookingFeeOn: patch.on ?? state.platform.bookingFeeOn, bookingFeeCents: patch.cents ?? state.platform.bookingFeeCents };
  persist();
}

/**
 * What a booking would cost this person on top of the salon's price. Only
 * customers StyleNow brought pay it: the salon's own link, QR code and
 * entries, and the salon's own customers, are free. Without a person: the
 * general amount (0 while the switch is off).
 */
export function bookingFeeFor(who?: { shopId: string; deviceId: string; source?: 'salon_link' | 'marketplace'; guestPhone?: string; guestEmail?: string }): number {
  if (!state.platform.bookingFeeOn) return 0;
  return who && resolveBookingSource(who) === 'salon_link' ? 0 : state.platform.bookingFeeCents;
}

/** The fee was paid. False when this seat's fee had already been paid by another checkout. */
export function recordBookingFeePaid(bookingId: string, by: { sessionId?: string; paymentIntentId?: string; label?: string }): boolean {
  const f = state.bookings.get(bookingId)?.bookingFee;
  if (!f) return true;
  if (f.status !== 'due') return f.sessionId === by.sessionId;
  Object.assign(f, { status: 'paid', paidAt: Date.now(), sessionId: by.sessionId, paymentIntentId: by.paymentIntentId, label: by.label?.slice(0, 40) });
  persist();
  return true;
}

/** Give the fee back. With a real payment behind it, it stays "refund_due" until Stripe has sent it. */
export function releaseBookingFee(bookingId: string): void {
  const f = state.bookings.get(bookingId)?.bookingFee;
  if (f?.status !== 'paid') return;
  f.status = f.paymentIntentId ? 'refund_due' : 'refunded';
  persist();
}

export function markBookingFeeRefunded(bookingId: string): void {
  const f = state.bookings.get(bookingId)?.bookingFee;
  if (f?.status !== 'refund_due') return;
  f.status = 'refunded';
  persist();
}

/** Fees Stripe still has to send back. */
export function bookingFeeRefundsDue(): string[] {
  return [...state.bookings.values()].filter((b) => b.bookingFee?.status === 'refund_due').map((b) => b.id);
}

/** Businesses are told this long before a commission starts (partner terms, sections 3 and 17). */
export const COMMISSION_NOTICE_DAYS = 30;

/**
 * Platform switch: commission for businesses. Off, StyleNow is free for them.
 * Switching it on starts it only after the notice period; every booking that
 * already exists at that moment stays free for good.
 */
export function setCommission(on: boolean, now = Date.now()): void {
  if (on && !state.platform.commissionFrom) {
    for (const b of state.bookings.values()) if (b.status !== 'completed') b.commissionPct = 0;
    state.platform = { ...state.platform, commissionFrom: addDays(isoDateOf(now), COMMISSION_NOTICE_DAYS) };
  } else if (!on) {
    state.platform = { ...state.platform, commissionFrom: null };
  }
  persist();
}

/**
 * May this salon record cash here — "paid cash", the cash book, sales at the
 * counter? In Germany software that CAN record cash counts as a till and needs
 * a certified TSE (AEAO zu § 146a AO, 1.2), so German salons have none of it
 * until the platform switches it on. What was recorded before stays stored.
 */
export function cashFunctionsOn(shopId: string): boolean {
  return state.platform.germanCash || shopCountry(shopId) !== 'DE';
}

/**
 * The part of a visit that was paid online. Worked out from the booking, not
 * read from paidCents: a visit completed with cash functions on is marked paid
 * in full. Products sold on the day are never part of the online payment.
 */
function onlinePartCents(b: Booking): number {
  if (!b.payment || b.payment.method === 'at_salon') return 0;
  const shelf = (b.retail ?? []).reduce((n, l) => n + l.priceCents * l.qty, 0);
  const online = b.quote.depositCents > 0 ? b.quote.depositCents : b.quote.totalCents - shelf;
  return Math.min(Math.max(online, 0), b.quote.totalCents);
}

/** A sale with no online payment behind it is a sale at the counter, i.e. cash. */
function assertSaleAllowed(shopId: string, payment?: { method: PaymentMethod }): void {
  if ((!payment || payment.method === 'at_salon') && !cashFunctionsOn(shopId)) throw new Error('cash_off');
}

/** Typed in by the business itself (walk-in, phone): the internal identity of exactly this business. */
function isShopEntry(b: { deviceId?: string; shopId?: string }): boolean {
  return Boolean(b.deviceId) && b.deviceId === `shop:${b.shopId}`;
}

/** The business's own booking: its link/QR, or typed in by the business itself (walk-in, phone). */
export function isOwnBooking(b: Pick<Booking, 'source' | 'deviceId' | 'shopId' | 'replaces'>): boolean {
  if (b.replaces) return false; // a cancelled StyleNow booking, entered again
  return b.source === 'salon_link' || isShopEntry(b);
}

/** Phone numbers compare on their last nine digits, so +49 170… and 0170… are the same person. */
function phoneTail(p?: string): string {
  const d = (p ?? '').replace(/\D/g, '');
  if (d.length < 7) return '';
  const tail = d.slice(-9);
  // Placeholders typed to get past a form ("0000000", "123456789") identify nobody.
  if (/^(\d)\1+$/.test(tail) || '01234567890123456789'.includes(tail) || '98765432109876543210'.includes(tail)) return '';
  return tail;
}

/** A booking that was really made: confirmed at some point, not an abandoned checkout. */
function wasReallyBooked(b: Booking): boolean {
  if (b.status === 'confirmed' || b.status === 'completed' || b.status === 'no_show') return true;
  return (b.status === 'cancelled_by_customer' || b.status === 'cancelled_by_shop') && Boolean(b.confirmedAt || b.payment || b.deviceId.startsWith('shop:'));
}

/**
 * Whose customer is this at this business? The person's FIRST real booking
 * there decides: if the business brought them (its own link or QR code, or
 * it entered the booking itself), they are the business's customer; if they
 * found it on StyleNow, StyleNow brought them. Matched by device, phone or
 * email, so a walk-in who later installs the app is still recognised.
 * null = never booked here before.
 */
export function customerBroughtBy(shopId: string, who: { deviceId: string; phone?: string; email?: string }): 'business' | 'stylenow' | null {
  const phone = phoneTail(who.phone);
  const email = (who.email ?? '').trim().toLowerCase();
  const device = who.deviceId.startsWith('shop:') ? '' : who.deviceId;
  let first: Booking | null = null;
  for (const b of state.bookings.values()) {
    if (b.shopId !== shopId || !wasReallyBooked(b)) continue;
    const same = (device && b.deviceId === device) || (phone && phoneTail(b.guestPhone) === phone) || (email && (b.guestEmail ?? '').toLowerCase() === email);
    if (!same) continue;
    if (!first || b.createdAt < first.createdAt) first = b;
  }
  // The list a business brought along counts like a first booking made on the day of the import.
  for (const c of state.importedCustomers.get(shopId) ?? []) {
    // each contact detail counts from the day IT was imported
    const since = Math.min(phone && phoneTail(c.phone) === phone ? (c.phoneAt ?? c.at) : Infinity, email && c.email === email ? (c.emailAt ?? c.at) : Infinity);
    if (since !== Infinity && (!first || since <= first.createdAt)) return 'business';
  }
  return first ? (isOwnBooking(first) ? 'business' : 'stylenow') : null;
}

// ---- bringing your customers along: CSV import ------------------------------------

export interface ImportedCustomer {
  name: string;
  phone: string;
  email: string;
  /** when the business imported them — decides "who had this customer first" */
  at: number;
  /** when the phone / email was added, if later than `at`: a contact detail filled in afterwards must not be backdated */
  phoneAt?: number;
  emailAt?: number;
}
/** Enough for any single business; keeps a pasted phone book from becoming a way around commission. */
export const IMPORT_CUSTOMERS_MAX = 5000;

/** One row from a spreadsheet, whatever its column names (English or German), or null if unusable. */
function cleanImportedCustomer(raw: unknown, now: number): ImportedCustomer | null {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const get = (...names: string[]) => {
    for (const [k, v] of Object.entries(r)) {
      const key = k.trim().toLowerCase().replace(/[\s_.\-]+/g, '');
      if (names.includes(key) && typeof v === 'string' && v.trim()) return v.trim();
    }
    return '';
  };
  const name = (get('name', 'fullname', 'kunde', 'kundin', 'kundenname', 'customer', 'client') || `${get('firstname', 'vorname', 'first')} ${get('lastname', 'nachname', 'surname', 'last')}`.trim()).slice(0, 80);
  const phoneRaw = get('phone', 'phonenumber', 'telefon', 'telefonnummer', 'tel', 'mobile', 'mobil', 'mobilnummer', 'mobiltelefon', 'handy', 'handynummer', 'cell');
  const phone = phoneTail(phoneRaw) ? phoneRaw.replace(/[^\d+ ]/g, '').replace(/\s+/g, ' ').trim().slice(0, 24) : '';
  const mail = get('email', 'emailadresse', 'emailaddress', 'mail').toLowerCase();
  const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail) ? mail.slice(0, 120) : '';
  if (!name || (!phone && !email)) return null;
  const at = typeof r.at === 'number' && r.at > 0 && r.at <= now ? r.at : now;
  return { name, phone, email, at };
}

/**
 * Import a business's existing customers (from a spreadsheet or another
 * booking tool). A row needs a name and a phone number or an email address.
 * The same person is never added twice; importing again updates the name and
 * fills in a missing phone or email, but keeps the original import date.
 */
export function importCustomers(shopId: string, rows: unknown[]): { added: number; updated: number; skipped: number; total: number } {
  if (!shopById(shopId)) throw new Error('shop_not_found');
  if (!Array.isArray(rows)) throw new Error('bad_rows');
  const now = Date.now();
  const list = [...(state.importedCustomers.get(shopId) ?? [])];
  let added = 0;
  let updated = 0;
  let skipped = 0;
  for (const raw of rows.slice(0, IMPORT_CUSTOMERS_MAX * 2)) {
    const c = cleanImportedCustomer({ ...(raw as object), at: undefined }, now);
    if (!c) {
      skipped++;
      continue;
    }
    const tail = phoneTail(c.phone);
    const at = list.findIndex((x) => (tail && phoneTail(x.phone) === tail) || (c.email && x.email === c.email));
    if (at >= 0) {
      const old = list[at];
      list[at] = {
        ...old,
        name: c.name,
        phone: old.phone || c.phone,
        email: old.email || c.email,
        // a detail added today counts from today, not from the day the row was first imported
        ...(!old.phone && c.phone ? { phoneAt: now } : {}),
        ...(!old.email && c.email ? { emailAt: now } : {}),
      };
      updated++;
    } else if (list.length >= IMPORT_CUSTOMERS_MAX) {
      skipped++;
    } else {
      list.push(c);
      added++;
    }
  }
  skipped += Math.max(0, rows.length - IMPORT_CUSTOMERS_MAX * 2);
  if (list.length) state.importedCustomers.set(shopId, list);
  persist();
  return { added, updated, skipped, total: list.length };
}

export function importedCustomerCount(shopId: string): number {
  return state.importedCustomers.get(shopId)?.length ?? 0;
}

/** Throw the imported list away again (customers who already booked keep their bookings). */
export function clearImportedCustomers(shopId: string): void {
  state.importedCustomers.delete(shopId);
  persist();
}

/**
 * Fixed when the booking is made and never looked up again: commission-free
 * ('salon_link') when the guest came through the business's own link, when
 * the business entered the booking itself, or — while the platform switch is
 * on — when the guest is already that business's own customer.
 */
function resolveBookingSource(input: { shopId: string; deviceId: string; source?: 'salon_link' | 'marketplace'; guestPhone?: string; guestEmail?: string }): 'salon_link' | 'marketplace' {
  if (input.source === 'salon_link' || isShopEntry(input)) return 'salon_link';
  if (state.platform.ownCustomersFree && customerBroughtBy(input.shopId, { deviceId: input.deviceId, phone: input.guestPhone, email: input.guestEmail }) === 'business') return 'salon_link';
  return 'marketplace';
}

/** How long after a cancellation the same visit, booked again, still counts as the same visit. */
export const REPLACE_WINDOW_DAYS = 14;

/**
 * Cancelling a StyleNow booking and entering it again as a walk-in (or sending
 * the guest through the business's own link) is the same visit: it keeps the
 * commission it had. Matched by device, phone or email; a business entry
 * without contact details is matched by the same name for the same service.
 * One cancelled booking can be replaced once.
 */
function replacedBooking(input: { shopId: string; deviceId: string; serviceIds: string[]; startsAt: number; guestName: string; guestPhone?: string; guestEmail?: string }): Booking | null {
  const now = Date.now();
  const phone = phoneTail(input.guestPhone);
  const email = (input.guestEmail ?? '').trim().toLowerCase();
  const name = input.guestName.trim().toLowerCase().replace(/\s+/g, ' ');
  const entry = isShopEntry(input);
  let best: Booking | null = null;
  for (const b of state.bookings.values()) {
    if (b.shopId !== input.shopId || (b.status !== 'cancelled_by_shop' && b.status !== 'cancelled_by_customer')) continue;
    if (b.source !== 'marketplace' && !b.replaces) continue;
    if (!b.commissionPct || b.replacedBy || !b.confirmedAt || !b.cancelledAt || now - b.cancelledAt > REPLACE_WINDOW_DAYS * 864e5) continue;
    if (Math.abs(input.startsAt - b.startsAt) > 60 * 864e5) continue; // a visit months away is a new one
    const samePerson = (!entry && b.deviceId === input.deviceId) || (phone && phoneTail(b.guestPhone) === phone) || (email && (b.guestEmail ?? '').toLowerCase() === email);
    const sameEntry = entry && !phone && name.length >= 3 && b.guestName.trim().toLowerCase().replace(/\s+/g, ' ') === name && b.serviceIds.some((x) => input.serviceIds.includes(x));
    if ((samePerson || sameEntry) && (!best || b.cancelledAt > best.cancelledAt!)) best = b;
  }
  return best;
}

/** Whose customer, and at what rate — both decided once, when the booking is made. */
function frozenCommissionTerms(input: HoldInput): { source: 'salon_link' | 'marketplace'; commissionPct: number; replaces?: string } {
  const source = resolveBookingSource(input);
  if (source === 'salon_link') {
    const old = replacedBooking(input);
    if (old) return { source: 'marketplace', commissionPct: old.commissionPct!, replaces: old.id };
  }
  const iso = new Date(input.startsAt).toISOString().slice(0, 10);
  return { source, commissionPct: source === 'salon_link' ? 0 : commissionPctOn(input.shopId, iso) };
}

export const PLATFORM_COMMISSION_PCT = 12;
/** Businesses pay no commission for their first six months on the platform. */
export const COMMISSION_FREE_MONTHS = 6;
/** The seeded launch salons count as live from the platform's launch. */
const LAUNCH_DATE = '2026-03-01';

export function shopLiveSince(shopId: string): string {
  return state.shopLiveSince.get(shopId) ?? LAUNCH_DATE;
}

/**
 * First day commission can be charged: the live date plus the free months —
 * and never before the platform's own start date plus the months this business
 * earned by inviting others. Only meaningful while a commission is switched on.
 */
export function commissionFreeUntil(shopId: string): string {
  const bonus = state.bonusFreeMonths.get(shopId) ?? 0;
  const own = plusMonths(shopLiveSince(shopId), COMMISSION_FREE_MONTHS + bonus);
  const from = state.platform.commissionFrom;
  const start = from ? plusMonths(from, bonus) : own;
  return start > own ? start : own;
}

function plusMonths(iso: string, n: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const months = m - 1 + n;
  const ny = y + Math.floor(months / 12);
  const nm = (months % 12) + 1;
  const last = new Date(Date.UTC(ny, nm, 0)).getUTCDate();
  return `${ny}-${String(nm).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
}

export interface PlatformShopRow {
  shopId: string;
  name: string;
  district: string;
  registered: boolean;
  paused: boolean;
  bookings: number;
  volumeCents: number;
  onlineCompletedCents: number;
  commissionCents: number;
  /** StyleNow's half of the no-show and late-cancellation fees that were paid */
  feeCents: number;
  /** booking fees customers paid StyleNow and did not get back, VAT included */
  bookingFeeCents: number;
  noShowPct: number | null;
  ratingAvg: number;
  /** ISO date the salon went live, and the first day commission applies. */
  liveSince: string;
  freeUntil: string;
  /** automatic payouts through the salon's own Stripe account */
  payouts: 'ready' | 'pending' | 'none';
  /** commission on pay-at-salon visits not yet collected */
  owedCents: number;
  /** customers on the business's imported list — a very large list deserves a look */
  importedCustomers: number;
  /** StyleNow bookings the business called off in this window — a high number deserves a look */
  cancelledByShop: number;
  /** StyleNow visits more than a day past that were never marked done, no-show or cancelled */
  openPast: number;
}

/**
 * The platform's view of every salon over a window: bookings made, money
 * booked, and what StyleNow earns: its half of the Prime premium and of paid
 * fees, plus the commission once the platform switches that on.
 */
export function platformOverview(fromIso: string, toIso: string): { rows: PlatformShopRow[]; totals: Omit<PlatformShopRow, 'shopId' | 'name' | 'district' | 'registered' | 'paused' | 'noShowPct' | 'ratingAvg' | 'liveSince' | 'freeUntil' | 'payouts' | 'owedCents' | 'importedCustomers' | 'cancelledByShop' | 'openPast'> } {
  const from = dayStart(fromIso);
  const to = dayStart(addDays(toIso, 1));
  const rows = new Map<string, PlatformShopRow & { noShows: number; settled: number; chargeable: number }>();
  for (const s of allShops()) {
    rows.set(s.id, {
      shopId: s.id, name: s.name, district: s.district, registered: state.registeredShops.has(s.id),
      paused: state.pausedShops.has(s.id), bookings: 0, volumeCents: 0, onlineCompletedCents: 0,
      commissionCents: 0, feeCents: 0, bookingFeeCents: 0, noShowPct: null, ratingAvg: s.ratingAvg, noShows: 0, settled: 0,
      liveSince: shopLiveSince(s.id), freeUntil: commissionFreeUntil(s.id), chargeable: 0, owedCents: commissionOwedBy(s.id), importedCustomers: importedCustomerCount(s.id), cancelledByShop: 0, openPast: 0,
      payouts: (() => {
        const a = state.payoutAccounts.get(s.id);
        return !a ? 'none' : a.payoutsEnabled ? 'ready' : 'pending';
      })(),
    });
  }
  for (const b of state.bookings.values()) {
    if (b.startsAt < from || b.startsAt >= to) continue;
    const r = rows.get(b.shopId);
    if (!r || b.status === 'hold') continue;
    r.bookings += 1;
    if (b.status === 'confirmed' || b.status === 'completed') r.volumeCents += b.quote.totalCents;
    if (b.status === 'completed' || b.status === 'no_show') r.settled += 1;
    if (b.status === 'no_show') r.noShows += 1;
    r.feeCents += feeHeldCents(b) - salonFeeCents(b);
    if (b.bookingFee?.status === 'paid') r.bookingFeeCents += b.bookingFee.cents;
    if (!isOwnBooking(b) && !b.deviceId.startsWith('demo:')) {
      if (b.status === 'cancelled_by_shop') r.cancelledByShop += 1;
      if (b.status === 'confirmed' && b.endsAt < Date.now() - 864e5) r.openPast += 1;
    }
    if (b.status === 'completed') {
      if (b.payment && b.payment.method !== 'at_salon') r.onlineCompletedCents += b.quote.totalCents;
      // StyleNow's share: marketplace guests after the free months + half the Prime premium
      r.chargeable += b.commission?.shareCents ?? platformShareCents(b);
    }
  }
  const out: PlatformShopRow[] = [];
  const totals = { bookings: 0, volumeCents: 0, onlineCompletedCents: 0, commissionCents: 0, feeCents: 0, bookingFeeCents: 0 };
  for (const r of rows.values()) {
    r.commissionCents = r.chargeable;
    r.noShowPct = r.settled ? Math.round((r.noShows / r.settled) * 100) : null;
    const { noShows: _n, settled: _s, chargeable: _c, ...row } = r;
    out.push(row);
    totals.bookings += r.bookings;
    totals.volumeCents += r.volumeCents;
    totals.onlineCompletedCents += r.onlineCompletedCents;
    totals.commissionCents += r.commissionCents;
    totals.feeCents += r.feeCents;
    totals.bookingFeeCents += r.bookingFeeCents;
  }
  out.sort((a, b) => b.volumeCents - a.volumeCents);
  return { rows: out, totals };
}

/** Take a salon off search and booking, or put it back. Existing bookings stand. */
export function setShopPaused(shopId: string, paused: boolean): void {
  if (!shopById(shopId)) throw new Error('not_found');
  if (paused) state.pausedShops.add(shopId);
  else state.pausedShops.delete(shopId);
  persist();
}

const CATEGORY_MAP: Record<string, SeedShop['category']> = {
  hair: 'hair', barber: 'barber', nails: 'nails', brows: 'brows', makeup: 'makeup',
  skincare: 'spa', massage: 'spa', waxing: 'spa', tanning: 'spa', tattoo: 'tattoo',
};
const CATEGORY_LOOK: Record<SeedShop['category'], { emoji: string; gradient: [string, string] }> = {
  hair: { emoji: '💇', gradient: ['#5c4b8a', '#b4552d'] },
  barber: { emoji: '💈', gradient: ['#2b2b2b', '#5b5b5b'] },
  nails: { emoji: '💅', gradient: ['#d94f8a', '#f2a1c0'] },
  brows: { emoji: '👁️', gradient: ['#7a4e8c', '#c29bd3'] },
  mobile: { emoji: '🚗', gradient: ['#139a74', '#3fd97a'] },
  spa: { emoji: '💆', gradient: ['#1f6f6b', '#7cc6a9'] },
  makeup: { emoji: '💄', gradient: ['#c0446d', '#f07a8c'] },
  tattoo: { emoji: '🖋️', gradient: ['#1d1d1d', '#4a4a4a'] },
  physio: { emoji: '🤸', gradient: ['#1e5f8c', '#5bb3d9'] },
  kids: { emoji: '🧒', gradient: ['#f6a53c', '#fbd38d'] },
};

const clampNum = (v: unknown, min: number, max: number, fallback: number) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(Math.max(Math.round(n), min), max) : fallback;
};

function shopFromApplication(app: ShopApplication): SeedShop {
  const d = app.data as {
    business?: { displayName?: string; legalName?: string; categories?: string[] };
    locations?: Array<{ mobile?: boolean; street?: string; zip?: string; city?: string; district?: string }>;
    offer?: {
      openingHours?: Record<string, { open?: string; close?: string; closed?: boolean }>;
      services?: Array<{ name?: string; priceCents?: number; durationMin?: number }>;
      staffCount?: number;
      languages?: string[];
    };
    payoutAndPolicy?: { freeUntilHours?: number; lateFeePercent?: number; noShowFeePercent?: number; depositPercent?: number };
  };
  const name = (d.business?.displayName || d.business?.legalName || 'New salon').trim().slice(0, 60);
  const loc = d.locations?.[0] ?? {};
  const isMobile = Boolean(loc.mobile);
  const category: SeedShop['category'] = isMobile
    ? 'mobile'
    : (d.business?.categories ?? []).map((c) => CATEGORY_MAP[c]).find(Boolean) ?? 'hair';
  const look = CATEGORY_LOOK[category];
  const place =
    resolveLocation(loc.zip ?? '') ?? resolveLocation(loc.district ?? '') ?? resolveLocation(loc.city ?? '') ?? { ...USER_LOCATION, label: 'Berlin' };
  const district = (loc.district || place.label.replace(/^\d{5}\s*·\s*/, '') || 'Berlin').trim();
  const id = `shop-reg-${app.id.split('-')[1]}-${hash(app.id).toString(36)}`;
  const base = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'salon';
  let slug = base;
  for (let n = 2; shopBySlug(slug); n++) slug = `${base}-${n}`;

  const services: SeedService[] = (d.offer?.services ?? [])
    .filter((s) => s.name && Number(s.priceCents) > 0)
    .slice(0, 40)
    .map((s, i) => ({
      id: `${id}-svc-${i + 1}`,
      emoji: look.emoji,
      name: { en: String(s.name).slice(0, 60), de: String(s.name).slice(0, 60) },
      durationMin: clampNum(s.durationMin, 10, 480, 45),
      processingGapMin: 0,
      finishMin: 0,
      basePriceCents: clampNum(s.priceCents, 100, 1_000_000, 3000),
      vatRateBps: 1900,
      dynamicPricing: false,
    }));
  if (!services.length) throw new Error('no_services');

  const toMin = (hhmm?: string) => {
    const [h, m] = String(hhmm ?? '').split(':').map(Number);
    return Number.isFinite(h) ? h * 60 + (Number.isFinite(m) ? m : 0) : NaN;
  };
  const shifts: Partial<Record<number, Array<{ startMin: number; endMin: number }>>> = {};
  for (let dow = 1; dow <= 7; dow++) {
    const h = d.offer?.openingHours?.[String(dow)];
    const start = toMin(h?.open);
    const end = toMin(h?.close);
    if (!h || h.closed || !(end > start)) continue;
    shifts[dow] = [{ startMin: start, endMin: Math.min(end, 24 * 60) }];
  }
  const staffCount = clampNum(d.offer?.staffCount, 1, 30, 1);
  const staff = Array.from({ length: staffCount }, (_, i) => ({
    id: `${id}-st-${i + 1}`,
    name: staffCount === 1 ? name : `Stylist ${i + 1}`,
    role: { en: 'Stylist', de: 'Stylist:in' },
    tier: 'stylist' as const,
    shifts,
  }));
  const p = d.payoutAndPolicy ?? {};
  const langs = (d.offer?.languages ?? ['de']).filter((l) => typeof l === 'string').slice(0, 8);
  const street = [loc.street, [loc.zip, loc.city].filter(Boolean).join(' ')].filter(Boolean).join(', ');

  return {
    id,
    slug,
    name,
    category,
    tagline: { en: `${name} in ${district}`, de: `${name} in ${district}` },
    about: { en: `New on StyleNow — ${name}, ${district}.`, de: `Neu auf StyleNow — ${name}, ${district}.` },
    address: street || district,
    district,
    lat: place.lat,
    lng: place.lng,
    gradient: look.gradient,
    emoji: look.emoji,
    languagesSpoken: langs.length ? langs : ['de'],
    ratingAvg: 0,
    ratingCount: 0,
    isNew: true,
    isMobile,
    chainId: null,
    tags: [],
    semanticSimilarity: 0.5,
    cancellationRate: 0,
    rules: STANDARD_RULES,
    depositPercent: clampNum(p.depositPercent, 0, 100, 0),
    policy: {
      freeUntilHours: clampNum(p.freeUntilHours, 0, 168, 24),
      lateFeePercent: clampNum(p.lateFeePercent, 0, 100, 50),
      noShowFeePercent: clampNum(p.noShowFeePercent, 0, 100, 100),
    },
    timezone: 'Europe/Berlin',
    services,
    staff,
    pricingRules: [],
    reviews: [],
  };
}

export function applicationsForDevice(deviceId: string): ShopApplication[] {
  return [...state.applications.values()]
    .filter((a) => a.deviceId === deviceId)
    .sort((a, b) => b.createdAt - a.createdAt);
}

export interface ShopWaitlistRow {
  id: string;
  isoDate: string;
  serviceIds: string[];
  serviceNames: Array<{ en: string; de: string }>;
  createdAt: number;
  /** free starts that day for what they asked for — the reason to call them */
  freeSlots: number;
  nextFreeAt: number | null;
  /** the first few free starts, so an offer is one tap rather than a search */
  slotStarts: number[];
  /** what this request is worth at list price — the money the gap is holding */
  valueCents: number;
  /** live offer, if one is out; expired offers read as no offer */
  offer: { startsAt: number; expiresAt: number } | null;
}

/**
 * Who is waiting, and whether anything has opened up for them.
 *
 * The waitlist existed but only the customer could see it, so a cancellation
 * freed a seat and nobody was told. This is the other half: the front desk
 * sees who wanted that day and whether it is now bookable.
 */
export function waitlistForShop(shopId: string, fromIso: string): ShopWaitlistRow[] {
  const shop = shopById(shopId);
  if (!shop) return [];
  return [...state.waitlist.values()]
    .filter((w) => w.shopId === shopId && w.isoDate >= fromIso)
    .sort((a, b) => (a.isoDate === b.isoDate ? a.createdAt - b.createdAt : a.isoDate < b.isoDate ? -1 : 1))
    .map((w) => {
      let slots: ApiSlot[] = [];
      try {
        slots = availability(shopId, w.serviceIds, w.isoDate, `shop:${shopId}`, null).slots;
      } catch {
        slots = []; // service archived since they joined — nothing to offer
      }
      return {
        id: w.id,
        isoDate: w.isoDate,
        serviceIds: w.serviceIds,
        serviceNames: w.serviceIds.map((id) => serviceOf(shop, id)?.name ?? { en: id, de: id }),
        createdAt: w.createdAt,
        freeSlots: slots.length,
        nextFreeAt: slots[0]?.start ?? null,
        slotStarts: slots.slice(0, 4).map((s) => s.start),
        valueCents: w.serviceIds.reduce((n, id) => n + (serviceOf(shop, id)?.basePriceCents ?? 0), 0),
        offer: liveOffer(w),
      };
    });
}

/** An offer that has lapsed is not an offer — readers see it as none. */
function liveOffer(w: WaitlistEntry): { startsAt: number; expiresAt: number } | null {
  if (!w.offer) return null;
  if (w.offer.expiresAt < Date.now()) return null;
  return { startsAt: w.offer.startsAt, expiresAt: w.offer.expiresAt };
}

export const WAITLIST_OFFER_TTL_MIN = 30;

/**
 * Offer one concrete free time to somebody on the waiting list.
 *
 * Deliberately NOT a seat hold: the engine's holds are how money meets seats,
 * and parking a phantom hold for half an hour would block the very gap the
 * shop is trying to sell to anyone who walks in meanwhile. The offer is a
 * flag with a deadline — the customer books it through the normal
 * seat-before-money path, and if a walk-in beats them to it, the 409 flow
 * offers the alternatives it always offers. First come stays first served.
 */
export function offerWaitlistSlot(shopId: string, entryId: string, startsAt: number): WaitlistEntry {
  const w = state.waitlist.get(entryId);
  if (!w || w.shopId !== shopId) throw new Error('not_found');
  // Only offer what is actually free right now, for exactly what they asked.
  const slots = availability(shopId, w.serviceIds, isoDateOf(startsAt), `shop:${shopId}`, null).slots;
  if (!slots.some((s) => s.start === startsAt)) throw new Error('slot_gone');
  const now = Date.now();
  w.offer = { startsAt, offeredAt: now, expiresAt: now + WAITLIST_OFFER_TTL_MIN * 60_000 };
  persist();
  return w;
}

export function waitlistForDevice(deviceId: string): WaitlistView[] {
  return [...state.waitlist.values()]
    .filter((w) => w.deviceId === deviceId)
    .sort((a, b) => (a.isoDate < b.isoDate ? -1 : 1))
    .map((w) => {
      const shop = shopById(w.shopId);
      return {
        ...w,
        // The customer only ever sees a live offer; a lapsed one reads as none.
        offer: liveOffer(w) ?? undefined,
        shop: shop ? { slug: shop.slug, name: shop.name, emoji: shop.emoji } : null,
        serviceNames: w.serviceIds.map((id) => (shop ? serviceOf(shop, id)?.name : undefined) ?? { en: id, de: id }),
      };
    });
}

// ---------------------------------------------------------------------------
// family & friends — people this device books for besides themselves
// ---------------------------------------------------------------------------

export function savedPeople(deviceId: string): SavedPerson[] {
  return state.people.get(deviceId) ?? [];
}

export function addPerson(deviceId: string, input: { name: string; emoji?: string; note?: string }): SavedPerson {
  const name = input.name.trim().slice(0, 40);
  if (!name) throw new Error('bad_name');
  const person: SavedPerson = {
    id: `pp-${state.seq++}-${Date.now().toString(36)}`,
    name,
    emoji: input.emoji?.trim() || undefined,
    note: input.note?.trim().slice(0, 120) || undefined,
  };
  state.people.set(deviceId, [...savedPeople(deviceId), person]);
  persist();
  return person;
}

export function removePerson(deviceId: string, personId: string): void {
  state.people.set(deviceId, savedPeople(deviceId).filter((p) => p.id !== personId));
  persist();
}

// ---------------------------------------------------------------------------
// rebook cadence — "you're usually due about now", from the customer's own rhythm
// ---------------------------------------------------------------------------

export interface DueRebook {
  shopId: string;
  slug: string;
  shopName: string;
  shopEmoji: string;
  serviceId: string;
  serviceName: { en: string; de: string };
  /** the stylist they saw last, for the "book again with" deep link */
  staffId: string | null;
  personId: string | null;
  personName: string | null;
  medianGapDays: number;
  lastVisit: number;
  /** the moment they crossed their own median gap */
  dueSince: number;
}

/**
 * Where this device has a real rhythm (≥3 completed visits of the same
 * service at the same shop, per person), and that rhythm says a next visit
 * is overdue — with nothing already booked to answer it.
 */
export function rebookCadence(deviceId: string): DueRebook[] {
  const now = Date.now();
  const groups = new Map<string, { starts: number[]; last: Booking }>();
  const upcoming = new Set<string>();
  for (const b of state.bookings.values()) {
    if (b.deviceId !== deviceId) continue;
    const key = `${b.shopId}:${b.serviceIds[0]}:${b.forPersonId ?? ''}`;
    if (['confirmed', 'pending_payment'].includes(b.status) && b.startsAt > now) {
      upcoming.add(key);
      continue;
    }
    if (b.status !== 'completed') continue;
    const g = groups.get(key);
    if (!g) groups.set(key, { starts: [b.startsAt], last: b });
    else {
      g.starts.push(b.startsAt);
      if (b.startsAt > g.last.startsAt) g.last = b;
    }
  }
  const out: DueRebook[] = [];
  for (const [key, g] of groups) {
    if (g.starts.length < 3 || upcoming.has(key)) continue;
    const sorted = g.starts.sort((a, b) => a - b);
    const gaps = sorted.slice(1).map((s, i) => s - sorted[i]).sort((a, b) => a - b);
    const median = gaps[Math.floor(gaps.length / 2)];
    if (median < 7 * 864e5) continue; // sub-weekly noise is not a rhythm
    const last = sorted[sorted.length - 1];
    const dueSince = last + median;
    // overdue, but not so stale the habit is clearly over
    if (now < dueSince || now > last + median * 3) continue;
    const shop = shopById(g.last.shopId);
    if (!shop) continue;
    const svc = serviceOf(shop, g.last.serviceIds[0]);
    if (!svc || state.archivedServices.has(svc.id)) continue;
    const staffAlive = effectiveStaff(shop.id).some((s) => s.id === g.last.staffId);
    const person = g.last.forPersonId
      ? savedPeople(deviceId).find((p) => p.id === g.last.forPersonId) ?? null
      : null;
    out.push({
      shopId: shop.id,
      slug: shop.slug,
      shopName: shop.name,
      shopEmoji: shop.emoji,
      serviceId: svc.id,
      serviceName: svc.name,
      staffId: staffAlive ? g.last.staffId : null,
      personId: g.last.forPersonId ?? null,
      personName: person?.name ?? null,
      medianGapDays: Math.round(median / 864e5),
      lastVisit: last,
      dueSince,
    });
  }
  return out.sort((a, b) => a.dueSince - b.dueSince);
}

// ---------------------------------------------------------------------------
// the year recap — computed on this device, from this device's own bookings
// ---------------------------------------------------------------------------

export interface YearRecap {
  year: number;
  visits: number;
  spentCents: number;
  savedCents: number;
  tipCents: number;
  topShop: { name: string; emoji: string; slug: string; visits: number } | null;
  topStaff: { name: string; shopName: string; visits: number } | null;
  /** 1=Mon … 7=Sun */
  favDow: number | null;
  favHour: number | null;
  freeVisits: number;
}

export function customerRecap(deviceId: string, year: number): YearRecap {
  const byShop = new Map<string, number>();
  const byStaff = new Map<string, number>();
  const byDow = new Map<number, number>();
  const byHour = new Map<number, number>();
  let visits = 0;
  let spentCents = 0;
  let savedCents = 0;
  let tipCents = 0;
  let freeVisits = 0;
  for (const b of state.bookings.values()) {
    if (b.deviceId !== deviceId || b.status !== 'completed') continue;
    if (Number(isoDateOf(b.startsAt).slice(0, 4)) !== year) continue;
    visits += 1;
    spentCents += b.quote.totalCents + (b.tipCents ?? 0);
    savedCents += b.quote.discountCents;
    tipCents += b.tipCents ?? 0;
    if (b.stampFree) freeVisits += 1;
    byShop.set(b.shopId, (byShop.get(b.shopId) ?? 0) + 1);
    byStaff.set(`${b.shopId}:${b.staffId}`, (byStaff.get(`${b.shopId}:${b.staffId}`) ?? 0) + 1);
    byDow.set(isoDow(b.startsAt), (byDow.get(isoDow(b.startsAt)) ?? 0) + 1);
    const hour = Math.floor(minuteOfDay(b.startsAt) / 60);
    byHour.set(hour, (byHour.get(hour) ?? 0) + 1);
  }
  const top = <K,>(m: Map<K, number>): K | null =>
    [...m.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  const topShopId = top(byShop);
  const topShop = topShopId ? shopById(topShopId) : null;
  const topStaffKey = top(byStaff);
  let topStaff: YearRecap['topStaff'] = null;
  if (topStaffKey) {
    const [shopId, staffId] = topStaffKey.split(':');
    const shop = shopById(shopId);
    const st = shop ? effectiveStaff(shopId).find((s) => s.id === staffId) : null;
    if (shop && st) topStaff = { name: st.name, shopName: shop.name, visits: byStaff.get(topStaffKey)! };
  }
  return {
    year,
    visits,
    spentCents,
    savedCents,
    tipCents,
    topShop: topShop ? { name: topShop.name, emoji: topShop.emoji, slug: topShop.slug, visits: byShop.get(topShopId!)! } : null,
    topStaff,
    favDow: top(byDow),
    favHour: top(byHour),
    freeVisits,
  };
}

// ---------------------------------------------------------------------------
// privacy center — export everything, or blank the personal parts in place
// ---------------------------------------------------------------------------

/** Everything this device's data amounts to, as one JSON document. */
export function exportMyData(deviceId: string): Record<string, unknown> {
  const keys = new Set<string>([`d:${deviceId}`]);
  for (const b of state.bookings.values()) if (b.deviceId === deviceId) keys.add(customerKeyOf(b));
  const messages: Record<string, Message[]> = {};
  for (const [k, thread] of state.messages) {
    const key = k.slice(k.indexOf(':') + 1);
    if (keys.has(key)) messages[k] = thread;
  }
  return {
    exportedAt: new Date().toISOString(),
    deviceId,
    bookings: bookingsForDevice(deviceId),
    messages,
    giftCards: giftCardsForDevice(deviceId),
    stampCards: myStampCards(deviceId),
    loyaltyPoints: loyaltyBalance(deviceId),
    waitlist: waitlistForDevice(deviceId),
    referralCode: myReferralCode(deviceId),
    people: savedPeople(deviceId),
    careProfile: careProfile(deviceId),
    packages: myPackages(deviceId),
    memberships: [...state.memberships.values()].filter((m) => m.deviceId === deviceId),
    watches: [...state.watches.values()].filter((w) => w.deviceId === deviceId),
    disputes: myDisputes(deviceId),
    corporateBatches: myCorporateBatches(deviceId),
    follows: followedStaff(deviceId),
  };
}

/**
 * Art.-17-style erasure that keeps the shop's books lawful: names, phones,
 * notes, memos and message bodies go; amounts, statuses and timestamps stay,
 * because a Tagesabschluss must still add up after the person is gone.
 * Returns how many bookings were touched.
 */
export function eraseMyData(deviceId: string): number {
  const keys = new Set<string>([`d:${deviceId}`]);
  let touched = 0;
  const gone = { tails: new Set<string>(), mails: new Set<string>(), shops: new Set<string>() };
  for (const b of state.bookings.values()) {
    if (b.deviceId !== deviceId) continue;
    keys.add(customerKeyOf(b));
    // the same person on a business's imported list goes too
    gone.shops.add(b.shopId);
    if (phoneTail(b.guestPhone)) gone.tails.add(phoneTail(b.guestPhone));
    if (b.guestEmail) gone.mails.add(b.guestEmail.toLowerCase());
    b.guestName = '—';
    delete b.guestPhone;
    delete b.guestEmail; // an address identifies a person as surely as a number does
    delete b.guestNote;
    delete b.customerMemo;
    if (b.review) b.review.text = '';
    // the formula stays (the shop's business record); the free-text about
    // the person does not
    if (b.techRecord) delete b.techRecord.note;
    // a third party's real name, and health/disability flags — both go
    delete b.minor;
    delete b.access;
    // pictures the camera caught, and a real name typed as a signature —
    // both as personal as anything else erasure covers
    delete b.refPhotos;
    delete b.consent;
    delete b.marketingOk;
    // The card stays only while it still guarantees an open visit or an unpaid fee.
    if (cardNoLongerNeeded(b)) delete b.cardOnFile;
    touched += 1;
  }
  for (const [k, thread] of state.messages) {
    const key = k.slice(k.indexOf(':') + 1);
    if (!keys.has(key)) continue;
    for (const m of thread) if (m.from === 'customer') m.text = '—';
  }
  for (const shopId of gone.shops) {
    const list = state.importedCustomers.get(shopId);
    if (list) state.importedCustomers.set(shopId, list.filter((c) => !(gone.tails.has(phoneTail(c.phone)) || (c.email && gone.mails.has(c.email)))));
  }
  for (const [id, w] of state.waitlist) if (w.deviceId === deviceId) state.waitlist.delete(id);
  for (const [id, w] of state.watches) if (w.deviceId === deviceId) state.watches.delete(id);
  for (const [k, m] of state.memberships) if (m.deviceId === deviceId) state.memberships.delete(k);
  for (const [id, pk] of state.packages) if (pk.deviceId === deviceId) state.packages.delete(id);
  // the complaint's paper trail stays for the shop, the words do not
  for (const d of state.disputes.values()) if (d.deviceId === deviceId) d.text = '—';
  // the order's numbers stay (the shop's books), the company name does not —
  // and the name was stamped onto every minted card, so those copies go too
  for (const cb of state.corporate.values()) if (cb.deviceId === deviceId) cb.company = '—';
  for (const c of state.giftCards.values()) {
    if (c.buyerDeviceId !== deviceId) continue;
    delete c.fromName;
    delete c.toName;
    delete c.message;
  }
  state.people.delete(deviceId);
  // health data is the most sensitive record in the system — it goes first
  state.careProfiles.delete(deviceId);
  // keyed by deviceId exactly like people, two lines up — which stylists
  // someone follows is preference data, not a business record
  state.follows.delete(deviceId);
  persist();
  return touched;
}

// ---------------------------------------------------------------------------
// the shop floor: check-in, walk-in queue, logbook, checklists, Rezeptkarten
// ---------------------------------------------------------------------------

export const CHECKIN_WINDOW_MIN = 45;

/** "I'm here" — one tap, and the floor knows. Owner-only, near the start. */
export function checkIn(bookingId: string, deviceId: string): Booking {
  const b = state.bookings.get(bookingId);
  if (!b || b.deviceId !== deviceId) throw new Error('not_yours');
  if (b.status !== 'confirmed') throw new Error('not_checkinable');
  if (Math.abs(b.startsAt - Date.now()) > CHECKIN_WINDOW_MIN * 60_000) throw new Error('too_early');
  if (!b.checkedInAt) {
    b.checkedInAt = Date.now();
    delete b.lateByMin; // they are here — the heads-up has served its purpose
    persist();
  }
  return b;
}

export const REF_PHOTO_MAX = 3;

/**
 * "This is what I mean." A picture settles in one second what a paragraph of
 * guest note never quite does — the stylist sees them on the day plan.
 * Owner-only, and only while the visit is still ahead.
 */
export function addRefPhoto(bookingId: string, deviceId: string, dataUrl: string, caption = ''): Booking {
  const b = state.bookings.get(bookingId);
  if (!b || b.deviceId !== deviceId) throw new Error('not_yours');
  if (!dataUrl.startsWith('data:image/')) throw new Error('bad_image');
  if (!['confirmed', 'pending_payment', 'hold'].includes(b.status)) throw new Error('not_editable');
  const before = b.refPhotos ?? [];
  if (before.length >= REF_PHOTO_MAX) throw new Error('refs_full');
  b.refPhotos = [
    ...before,
    { id: `rp-${state.seq++}-${Date.now().toString(36)}`, dataUrl, caption: caption.trim().slice(0, 80), addedAt: Date.now() },
  ];
  if (!persist()) {
    // Same rule as addShopPhoto: a picture that only made it into memory
    // would vanish on the next reload with no explanation, and everything
    // else written since the last successful save — a cancel, a review —
    // would go quietly with it. Put it back the way it was and say so.
    b.refPhotos = before;
    persist();
    throw new PhotoStorageFull();
  }
  return b;
}

export function removeRefPhoto(bookingId: string, deviceId: string, photoId: string): Booking {
  const b = state.bookings.get(bookingId);
  if (!b || b.deviceId !== deviceId) throw new Error('not_yours');
  b.refPhotos = (b.refPhotos ?? []).filter((p) => p.id !== photoId);
  persist();
  return b;
}

// --- following a stylist ----------------------------------------------------

/** Follow / unfollow a stylist; returns whether the device now follows them. */
export function toggleFollowStaff(deviceId: string, staffId: string): boolean {
  const list = state.follows.get(deviceId) ?? [];
  const next = list.includes(staffId) ? list.filter((id) => id !== staffId) : [...list, staffId];
  state.follows.set(deviceId, next);
  persist();
  return next.includes(staffId);
}

export function followedStaff(deviceId: string): string[] {
  return state.follows.get(deviceId) ?? [];
}

/**
 * The people you follow and when they are next free — the question behind
 * "I only go to Lena" answered without hunting through days.
 */
/** One followed stylist's row — always identifiable, whether or not they have anything free. */
export interface FollowedOpening {
  staffId: string;
  staffName: string;
  shopId: string;
  shopSlug: string;
  shopName: string;
  /** null when nothing is bookable inside the horizon — still a real row, not "no data". */
  iso: string | null;
  start: number | null;
}

export function followedOpenings(deviceId: string, horizonDays = 14): FollowedOpening[] {
  return followedOpeningsFor(followedStaff(deviceId), deviceId, horizonDays);
}

/**
 * Same projection, with the staff list handed in rather than read off local
 * state — `followedStaff` lives only in the browser that toggled it, so the
 * server process (which is where the real bookings are, in server mode) has
 * no way to derive it on its own. The API layer resolves the local list first
 * and sends it along.
 *
 * A stylist with nothing free is still a row, not `null` — the panel can then
 * say "Lena, nothing free" instead of rendering a hole with no way to tell
 * whose hole it was.
 */
export function followedOpeningsFor(staffIds: string[], deviceId: string, horizonDays = 14): FollowedOpening[] {
  const out: FollowedOpening[] = [];
  const now = Date.now();
  for (const staffId of staffIds) {
    const shop = allShops().find((s) => effectiveStaff(s.id).some((st) => st.id === staffId));
    if (!shop) continue;
    const member = effectiveStaff(shop.id).find((st) => st.id === staffId)!;
    const svc = effectiveServices(shop.id).find((s) => s.popular) ?? effectiveServices(shop.id)[0];
    let hit: { iso: string; start: number } | null = null;
    for (let d = 0; d < horizonDays && !hit; d++) {
      const iso = addDays(isoDateOf(now), d);
      try {
        const slot = availability(shop.id, [svc.id], iso, deviceId, staffId).slots.find((s) => s.start > now);
        if (slot) hit = { iso, start: slot.start };
      } catch {
        // shop shut that day
      }
    }
    out.push({
      staffId,
      staffName: member.name,
      shopId: shop.id,
      shopSlug: shop.slug,
      shopName: shop.name,
      iso: hit?.iso ?? null,
      start: hit?.start ?? null,
    });
  }
  return out;
}

/**
 * The soonest bookable time for a service across a set of shops — the
 * "I don't care where, I need a cut this week" question.
 */
export function earliestAcross(
  shopIds: string[],
  deviceId: string,
  horizonDays = 14,
): Array<{ shopId: string; shopName: string; slug: string; emoji: string; iso: string; start: number; priceCents: number }> {
  const now = Date.now();
  const out: Array<{ shopId: string; shopName: string; slug: string; emoji: string; iso: string; start: number; priceCents: number }> = [];
  for (const shopId of shopIds) {
    const shop = shopById(shopId);
    if (!shop) continue;
    const svc = effectiveServices(shopId).find((s) => s.popular) ?? effectiveServices(shopId)[0];
    if (!svc) continue;
    for (let d = 0; d < horizonDays; d++) {
      const iso = addDays(isoDateOf(now), d);
      let slot;
      try {
        slot = availability(shopId, [svc.id], iso, deviceId, null).slots.find((s) => s.start > now);
      } catch {
        continue;
      }
      if (slot) {
        out.push({ shopId, shopName: shop.name, slug: shop.slug, emoji: shop.emoji, iso, start: slot.start, priceCents: slot.priceCents });
        break;
      }
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

// --- how long this person's visits really take ------------------------------

export const DURATION_SAMPLE_MIN = 3;

/**
 * Some people need twenty minutes more than the menu says, every time. The
 * shop already knows — it is in their own completed bookings — so say it out
 * loud instead of letting the day drift.
 */
export function durationHint(shopId: string, customerKey: string): { avgOverrunMin: number; visits: number } | null {
  let visits = 0;
  let total = 0;
  for (const b of state.bookings.values()) {
    if (b.shopId !== shopId || b.status !== 'completed' || customerKeyOf(b) !== customerKey) continue;
    if (!b.checkedInAt || !b.completedAt) continue;
    const planned = b.endsAt - b.startsAt;
    // The chair cannot start before the scheduled time no matter how early a
    // punctual guest checks in — check-in is accepted up to 45 minutes early
    // (CHECKIN_WINDOW_MIN), and counting that idle wait as chair time invented
    // an overrun for a guest who has never actually run long.
    const actual = b.completedAt - Math.max(b.checkedInAt, b.startsAt);
    total += Math.round((actual - planned) / 60000);
    visits += 1;
  }
  if (visits < DURATION_SAMPLE_MIN) return null;
  const avg = Math.round(total / visits);
  return Math.abs(avg) >= 10 ? { avgOverrunMin: avg, visits } : null;
}

// --- "leave by" --------------------------------------------------------------

export const TRAVEL_SPEEDS_KMH = { walk: 4.8, bike: 15, transit: 18, car: 22 } as const;
export type TravelMode = keyof typeof TRAVEL_SPEEDS_KMH;

/**
 * When to walk out of the door, from the distance the feed already knows and
 * an honest city speed — plus the buffer nobody regrets.
 */
export function leaveBy(
  shopId: string,
  startsAt: number,
  mode: TravelMode,
  from?: { lat: number; lng: number },
): { travelMin: number; leaveAt: number } | null {
  const shop = shopById(shopId);
  if (!shop) return null;
  const origin = from ?? USER_LOCATION;
  const metres = haversineM(origin, { lat: shop.lat, lng: shop.lng });
  const travelMin = Math.max(5, Math.round((metres / 1000 / TRAVEL_SPEEDS_KMH[mode]) * 60) + (mode === 'transit' ? 6 : 2));
  return { travelMin, leaveAt: startsAt - travelMin * 60_000 };
}

export const LATE_MAX_MIN = 60;

/**
 * "Running late" — one tap, and the floor can re-plan instead of wondering.
 * Owner-only, today's confirmed visits, capped: an hour late is a
 * reschedule, not a heads-up. 0 withdraws the announcement, because plans
 * change twice as often as they change once.
 */
export function setRunningLate(bookingId: string, deviceId: string, min: number): Booking {
  const b = state.bookings.get(bookingId);
  if (!b || b.deviceId !== deviceId) throw new Error('not_yours');
  if (b.status !== 'confirmed') throw new Error('not_late_able');
  if (!Number.isInteger(min) || min < 0 || min > LATE_MAX_MIN || (min > 0 && min < 5)) {
    throw new Error('bad_minutes');
  }
  // "Today" means the calendar day the visit sits on, not a rolling 12-hour
  // window: an evening appointment can be flagged in the morning, and
  // tomorrow's cannot be flagged tonight.
  if (isoDateOf(b.startsAt) !== isoDateOf(Date.now()) || Date.now() > b.endsAt) throw new Error('not_today');
  b.lateByMin = min > 0 ? min : undefined;
  persist();
  return b;
}

// --- walk-in queue (Laufkundschaft) ----------------------------------------

export function walkIns(shopId: string): WalkInEntry[] {
  // Yesterday's list is paper for the bin: only today's entries surface.
  const cutoff = dayStart(isoDateOf(Date.now()));
  return (state.walkIns.get(shopId) ?? []).filter((w) => w.arrivedAt >= cutoff);
}

export function addWalkIn(shopId: string, name: string, serviceIds: string[]): WalkInEntry {
  if (!shopById(shopId)) throw new Error('shop_not_found');
  const entry: WalkInEntry = {
    id: `wi-${state.seq++}-${Date.now().toString(36)}`,
    name: name.trim().slice(0, 40) || 'Walk-in',
    serviceIds,
    arrivedAt: Date.now(),
    state: 'queued',
  };
  state.walkIns.set(shopId, [...(state.walkIns.get(shopId) ?? []), entry]);
  persist();
  return entry;
}

export function setWalkInState(shopId: string, id: string, next: WalkInEntry['state']): void {
  const entry = (state.walkIns.get(shopId) ?? []).find((w) => w.id === id);
  if (!entry) throw new Error('not_found');
  entry.state = next;
  persist();
}

export function removeWalkIn(shopId: string, id: string): void {
  state.walkIns.set(shopId, (state.walkIns.get(shopId) ?? []).filter((w) => w.id !== id));
  persist();
}

/**
 * Give the walk-in a real seat: the next free start today (backfill projection,
 * so "five minutes ago" still works), booked through the same contract as any
 * booking. The queue entry flips to serving.
 */
export function convertWalkIn(shopId: string, id: string): Booking {
  const entry = (state.walkIns.get(shopId) ?? []).find((w) => w.id === id);
  if (!entry) throw new Error('not_found');
  if (entry.state !== 'queued') throw new Error('already_seated'); // a double tap must not book twice
  const iso = isoDateOf(Date.now());
  const { slots } = availability(shopId, entry.serviceIds, iso, `shop:${shopId}`, null, { backfill: true });
  // the nearest seat to *now*, past or future
  const best = [...slots].sort(
    (a, b) => Math.abs(a.start - Date.now()) - Math.abs(b.start - Date.now()),
  )[0];
  if (!best) throw new Error('no_seat_today');
  const booking = createShopBooking(shopId, entry.serviceIds, best.suggestedStaffId, best.start, entry.name);
  entry.state = 'serving';
  persist();
  return booking;
}

/** An honest "about X minutes": time to the next free chair, plus the queue ahead. */
export function estimatedWaitMin(shopId: string): number | null {
  const queued = walkIns(shopId).filter((w) => w.state === 'queued');
  const shop = shopById(shopId);
  if (!shop) return null;
  const iso = isoDateOf(Date.now());
  let first: number | null = null;
  try {
    const { slots } = availability(shopId, [effectiveServices(shopId)[0]?.id].filter(Boolean) as string[], iso, `shop:${shopId}`);
    first = slots.find((s) => s.start > Date.now())?.start ?? null;
  } catch {
    return null;
  }
  if (first === null) return null;
  const baseMin = Math.max(0, Math.round((first - Date.now()) / 60_000));
  const chairs = Math.max(1, effectiveStaff(shopId).length);
  const menu = new Map(effectiveServices(shopId).map((s) => [s.id, s]));
  const queueMin = queued.reduce(
    (sum, w) => sum + w.serviceIds.reduce((n, sid) => n + (menu.get(sid)?.durationMin ?? 30), 0),
    0,
  );
  return baseMin + Math.round(queueMin / chairs);
}

/** What the shop page may say: how many are waiting, and roughly how long. */
export function publicQueue(shopId: string): { queued: number; waitMin: number | null } {
  const queued = walkIns(shopId).filter((w) => w.state === 'queued').length;
  return { queued, waitMin: queued > 0 ? estimatedWaitMin(shopId) : null };
}

// --- Übergabebuch (team logbook) -------------------------------------------

export function logEntries(shopId: string): LogEntry[] {
  return [...(state.logEntries.get(shopId) ?? [])].sort(
    (a, b) => Number(b.pinned ?? false) - Number(a.pinned ?? false) || b.at - a.at,
  );
}

export function addLogEntry(shopId: string, authorStaffId: string, text: string, pinned = false): LogEntry {
  const clean = text.trim().slice(0, 500);
  if (!clean) throw new Error('bad_text');
  const entry: LogEntry = {
    id: `lg-${state.seq++}-${Date.now().toString(36)}`,
    isoDate: isoDateOf(Date.now()),
    authorStaffId,
    text: clean,
    pinned: pinned || undefined,
    ackBy: [],
    at: Date.now(),
  };
  state.logEntries.set(shopId, [...(state.logEntries.get(shopId) ?? []), entry]);
  persist();
  return entry;
}

export function ackLogEntry(shopId: string, entryId: string, staffId: string): void {
  const entry = (state.logEntries.get(shopId) ?? []).find((e) => e.id === entryId);
  if (!entry) throw new Error('not_found');
  if (!entry.ackBy.includes(staffId)) {
    entry.ackBy.push(staffId);
    persist();
  }
}

export function deleteLogEntry(shopId: string, entryId: string): void {
  state.logEntries.set(shopId, (state.logEntries.get(shopId) ?? []).filter((e) => e.id !== entryId));
  persist();
}

// --- opening & closing checklists (Putzplan) --------------------------------

export function checklists(shopId: string): ChecklistTemplate[] {
  return state.checklists.get(shopId) ?? [];
}

export function saveChecklist(shopId: string, tpl: Omit<ChecklistTemplate, 'id'> & { id?: string }): ChecklistTemplate {
  const items = tpl.items
    .map((i) => ({ id: i.id || `ci-${state.seq++}`, label: i.label.trim().slice(0, 80) }))
    .filter((i) => i.label);
  if (items.length === 0) throw new Error('bad_items');
  const list = [...(state.checklists.get(shopId) ?? [])];
  const saved: ChecklistTemplate = { id: tpl.id || `cl-${state.seq++}`, kind: tpl.kind, items };
  const at = list.findIndex((c) => c.id === saved.id);
  if (at >= 0) list[at] = saved;
  else list.push(saved);
  state.checklists.set(shopId, list);
  persist();
  return saved;
}

export function deleteChecklist(shopId: string, id: string): void {
  state.checklists.set(shopId, (state.checklists.get(shopId) ?? []).filter((c) => c.id !== id));
  persist();
}

export function checklistTicks(shopId: string, iso: string): ChecklistTick[] {
  return state.checklistTicks.get(`${shopId}:${iso}`) ?? [];
}

/** Toggle: an unticked item gets a tick with a name on it; a ticked one clears. */
export function tickChecklistItem(shopId: string, iso: string, itemId: string, staffId: string): void {
  const key = `${shopId}:${iso}`;
  const ticks = state.checklistTicks.get(key) ?? [];
  const at = ticks.findIndex((t) => t.itemId === itemId);
  if (at >= 0) ticks.splice(at, 1);
  else ticks.push({ itemId, staffId, at: Date.now() });
  state.checklistTicks.set(key, ticks);
  persist();
}

export function checklistCompletion(
  shopId: string,
  iso: string,
): Array<{ template: ChecklistTemplate; done: number; total: number }> {
  const done = new Set(checklistTicks(shopId, iso).map((t) => t.itemId));
  return checklists(shopId).map((template) => ({
    template,
    done: template.items.filter((i) => done.has(i.id)).length,
    total: template.items.length,
  }));
}

// --- Rezeptkarten (colour formula records) ----------------------------------

export function setTechRecord(
  shopId: string,
  bookingId: string,
  rec: { formula: string; developer?: string; processingMin?: number; note?: string; byStaffId: string },
): Booking {
  const b = state.bookings.get(bookingId);
  if (!b || b.shopId !== shopId) throw new Error('not_found');
  if (!['confirmed', 'completed'].includes(b.status)) throw new Error('not_recordable');
  const formula = rec.formula.trim().slice(0, 120);
  if (!formula) throw new Error('bad_formula');
  b.techRecord = {
    formula,
    developer: rec.developer?.trim().slice(0, 40) || undefined,
    processingMin: rec.processingMin || undefined,
    note: rec.note?.trim().slice(0, 200) || undefined,
    byStaffId: rec.byStaffId,
    at: Date.now(),
  };
  persist();
  return b;
}

/** The newest card for this customer at this shop — what a stand-in needs. */
export function latestTechRecord(
  shopId: string,
  customerKey: string,
): { record: TechRecord; bookingId: string; startsAt: number } | null {
  let best: { record: TechRecord; bookingId: string; startsAt: number } | null = null;
  for (const b of state.bookings.values()) {
    if (b.shopId !== shopId || !b.techRecord) continue;
    if (customerKeyOf(b) !== customerKey) continue;
    // Written-later wins; same moment (a backfill session) → the newer visit.
    if (
      !best ||
      b.techRecord.at > best.record.at ||
      (b.techRecord.at === best.record.at && b.startsAt > best.startsAt)
    ) {
      best = { record: b.techRecord, bookingId: b.id, startsAt: b.startsAt };
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Kassenbuch — physical money, day by day
// ---------------------------------------------------------------------------

export function cashEntries(shopId: string, iso: string): CashEntry[] {
  return state.cashEntries.get(`${shopId}:${iso}`) ?? [];
}

export function addCashEntry(
  shopId: string,
  iso: string,
  input: { kind: CashEntry['kind']; amountCents: number; note?: string },
): CashEntry {
  if (!cashFunctionsOn(shopId)) throw new Error('cash_off');
  if (!['float', 'expense', 'tip_payout', 'correction', 'count'].includes(input.kind)) throw new Error('bad_kind');
  const cents = Math.round(input.amountCents);
  if (!Number.isFinite(cents)) throw new Error('bad_amount');
  if (input.kind !== 'correction' && cents < 0) throw new Error('bad_amount');
  if (cents === 0 && input.kind !== 'count') throw new Error('bad_amount');
  const entry: CashEntry = {
    id: `ce-${state.seq++}-${Date.now().toString(36)}`,
    kind: input.kind,
    amountCents: cents,
    note: input.note?.trim().slice(0, 80) || undefined,
    at: Date.now(),
  };
  const key = `${shopId}:${iso}`;
  state.cashEntries.set(key, [...(state.cashEntries.get(key) ?? []), entry]);
  persist();
  return entry;
}

export function deleteCashEntry(shopId: string, iso: string, id: string): void {
  if (!cashFunctionsOn(shopId)) throw new Error('cash_off');
  const key = `${shopId}:${iso}`;
  state.cashEntries.set(key, (state.cashEntries.get(key) ?? []).filter((e) => e.id !== id));
  persist();
}

export interface DrawerReport {
  entries: CashEntry[];
  /** float + cash takings + counter gift sales − expenses − tip payouts ± corrections */
  expectedCents: number;
  /** the last 'count' entry, if the drawer was counted */
  countedCents: number | null;
  differenceCents: number | null;
}

/** What should be in the drawer tonight, and — once counted — the Differenz. */
export function drawerReport(shopId: string, iso: string): DrawerReport {
  const entries = cashEntries(shopId, iso);
  const dStart = dayStart(iso);
  const dEnd = dStart + 24 * 60 * MIN;
  // Settled at the counter — but only the cash ones are in the drawer. A card
  // tapped on the salon's own terminal never touches it, and counting it as
  // cash made every close look short by exactly those visits.
  let atSalon = 0;
  for (const b of state.bookings.values()) {
    if (b.shopId !== shopId || b.status !== 'completed') continue;
    if (b.startsAt < dStart || b.startsAt >= dEnd) continue;
    if ((b.payment?.method ?? 'at_salon') !== 'at_salon') continue;
    if (b.settledBy === 'card') continue;
    atSalon += b.quote.totalCents + (b.tipCents ?? 0);
  }
  // Counter gift sales are cash in the drawer; online-paid cards are not.
  // Counter sales carry payment.method 'at_salon'; goodwill mints are free.
  let giftCash = 0;
  for (const c of state.giftCards.values()) {
    if (c.shopId !== shopId || c.fromName === 'Goodwill') continue;
    if (c.payment && c.payment.method !== 'at_salon') continue;
    if (c.createdAt >= dStart && c.createdAt < dEnd) giftCash += c.initialCents;
  }
  // A deposit booking pays the deposit online and settles the rest at the
  // till — that remainder belongs in the drawer even though the booking's
  // payment method says "card".
  let remainderCash = 0;
  for (const b of state.bookings.values()) {
    if (b.shopId !== shopId || b.status !== 'completed') continue;
    if (b.startsAt < dStart || b.startsAt >= dEnd) continue;
    if (!b.payment || b.payment.method === 'at_salon') continue;
    if (b.settledBy === 'card') continue; // the rest went on the terminal
    if (b.quote.depositCents > 0 && b.quote.depositCents < b.quote.totalCents) {
      remainderCash += b.quote.totalCents - b.quote.depositCents + (b.tipCents ?? 0);
    }
  }
  let expected = atSalon + giftCash + remainderCash;
  let counted: number | null = null;
  for (const e of entries) {
    if (e.kind === 'float') expected += e.amountCents;
    else if (e.kind === 'expense' || e.kind === 'tip_payout') expected -= e.amountCents;
    else if (e.kind === 'correction') expected += e.amountCents;
    else if (e.kind === 'count') counted = e.amountCents; // the last count wins
  }
  return {
    entries,
    expectedCents: expected,
    countedCents: counted,
    differenceCents: counted === null ? null : counted - expected,
  };
}

// ---------------------------------------------------------------------------
// Provisionsabrechnung — per-stylist earnings over a range
// ---------------------------------------------------------------------------

export interface StaffEarningsRow {
  staffId: string;
  name: string;
  bookingCount: number;
  serviceCents: number;
  tipCents: number;
  commissionPercent: number;
  commissionCents: number;
}

export function staffEarningsReport(shopId: string, fromIso: string, toIso: string): StaffEarningsRow[] {
  const from = dayStart(fromIso);
  const to = dayStart(toIso) + 24 * 60 * MIN;
  const byStaff = new Map<string, { count: number; serviceCents: number; tipCents: number }>();
  for (const b of state.bookings.values()) {
    if (b.shopId !== shopId || b.status !== 'completed') continue;
    if (b.startsAt < from || b.startsAt >= to) continue;
    const row = byStaff.get(b.staffId) ?? { count: 0, serviceCents: 0, tipCents: 0 };
    row.count += 1;
    // Commission is earned on the work done, not on how it was funded: a
    // stamp-free or gift-covered visit still filled the chair, so the
    // pre-discount service value is what the percent applies to.
    row.serviceCents += b.quote.subtotalCents;
    row.tipCents += b.tipCents ?? 0;
    byStaff.set(b.staffId, row);
  }
  // Archived colleagues keep their history — a Provisionsabrechnung that
  // silently drops someone who left mid-month pays them nothing for it.
  const shop = shopById(shopId);
  const everyone = new Map<string, StaffMember>();
  for (const s of shop?.staff ?? []) {
    everyone.set(s.id, { id: s.id, name: s.name, role: s.role, tier: s.tier, shifts: s.shifts });
  }
  for (const s of state.customStaff.get(shopId) ?? []) everyone.set(s.id, s);
  for (const [id, base] of everyone) everyone.set(id, { ...base, ...(state.staffOverrides.get(id) ?? {}) });
  return [...everyone.values()]
    .filter((st) => !state.archivedStaff.has(st.id) || byStaff.has(st.id))
    .map((st) => {
      const row = byStaff.get(st.id) ?? { count: 0, serviceCents: 0, tipCents: 0 };
      const pct = st.commissionPercent ?? 0;
      return {
        staffId: st.id,
        name: st.name,
        bookingCount: row.count,
        serviceCents: row.serviceCents,
        tipCents: row.tipCents,
        commissionPercent: pct,
        commissionCents: Math.round((row.serviceCents * pct) / 100),
      };
    })
    .sort((a, b) => b.serviceCents - a.serviceCents);
}

// ---------------------------------------------------------------------------
// utilization & price fit — where the chairs stand empty, what fills them
// ---------------------------------------------------------------------------

export interface UtilizationReport {
  /** booked share of rostered minutes per weekday/day-part; null = never open */
  grid: Array<{ dow: number; part: 'morning' | 'afternoon' | 'evening'; bookedPct: number | null }>;
  services: Array<{
    serviceId: string;
    name: { en: string; de: string };
    emoji: string;
    count: number;
    revenueCents: number;
    perChairHourCents: number;
  }>;
}

export function utilizationReport(shopId: string, fromIso: string, toIso: string): UtilizationReport {
  const shop = shopById(shopId);
  if (!shop) return { grid: [], services: [] };
  const PARTS = { morning: [0, 12 * 60], afternoon: [12 * 60, 17 * 60], evening: [17 * 60, 24 * 60] } as const;
  const capacity = new Map<string, number>();
  const booked = new Map<string, number>();

  for (let iso = fromIso; iso <= toIso; iso = addDays(iso, 1)) {
    const dow = isoDow(dayStart(iso) + 12 * 60 * MIN);
    for (const st of effectiveStaff(shopId)) {
      for (const w of staffWindows(shop, st.id, iso)) {
        for (const part of ['morning', 'afternoon', 'evening'] as const) {
          const a = dayStart(iso) + PARTS[part][0] * MIN;
          const z = dayStart(iso) + PARTS[part][1] * MIN;
          const overlap = Math.max(0, Math.min(w.end, z) - Math.max(w.start, a));
          if (overlap > 0) {
            const key = `${dow}:${part}`;
            capacity.set(key, (capacity.get(key) ?? 0) + overlap / MIN);
          }
        }
      }
    }
  }
  const from = dayStart(fromIso);
  const to = dayStart(toIso) + 24 * 60 * MIN;
  const svcCount = new Map<string, { count: number; revenueCents: number; minutes: number }>();
  for (const b of state.bookings.values()) {
    if (b.shopId !== shopId || b.startsAt < from || b.startsAt >= to) continue;
    if (!['confirmed', 'completed'].includes(b.status)) continue;
    const dow = isoDow(b.startsAt);
    // The chair's real occupancy is staffRanges (the processing gap is
    // released and sellable); startsAt..endsAt would overstate utilization.
    const occupied = b.staffRanges.length > 0 ? b.staffRanges : [{ start: b.startsAt, end: b.endsAt }];
    for (const part of ['morning', 'afternoon', 'evening'] as const) {
      const a = dayStart(isoDateOf(b.startsAt)) + PARTS[part][0] * MIN;
      const z = dayStart(isoDateOf(b.startsAt)) + PARTS[part][1] * MIN;
      let overlap = 0;
      for (const r of occupied) overlap += Math.max(0, Math.min(r.end, z) - Math.max(r.start, a));
      if (overlap > 0) {
        const key = `${dow}:${part}`;
        booked.set(key, (booked.get(key) ?? 0) + overlap / MIN);
      }
    }
    const share = b.serviceIds.length;
    for (const sid of b.serviceIds) {
      const svc = serviceOf(shop, sid);
      if (!svc) continue;
      const row = svcCount.get(sid) ?? { count: 0, revenueCents: 0, minutes: 0 };
      row.count += 1;
      row.revenueCents += Math.round(b.quote.totalCents / share);
      row.minutes += svc.durationMin;
      svcCount.set(sid, row);
    }
  }

  const grid: UtilizationReport['grid'] = [];
  for (let dow = 1; dow <= 7; dow++) {
    for (const part of ['morning', 'afternoon', 'evening'] as const) {
      const cap = capacity.get(`${dow}:${part}`) ?? 0;
      grid.push({
        dow,
        part,
        bookedPct: cap === 0 ? null : Math.min(100, Math.round(((booked.get(`${dow}:${part}`) ?? 0) / cap) * 100)),
      });
    }
  }
  const services = [...svcCount.entries()]
    .map(([serviceId, row]) => {
      const svc = serviceOf(shop, serviceId)!;
      return {
        serviceId,
        name: svc.name,
        emoji: svc.emoji,
        count: row.count,
        revenueCents: row.revenueCents,
        perChairHourCents: row.minutes === 0 ? 0 : Math.round((row.revenueCents / row.minutes) * 60),
      };
    })
    .sort((a, b) => b.revenueCents - a.revenueCents);
  return { grid, services };
}

// ---------------------------------------------------------------------------
// patch-test passport — allergies and tests travel with the person
// ---------------------------------------------------------------------------

export const PATCH_TEST_VALID_DAYS = 183;

export function careProfile(deviceId: string): CareProfile {
  return state.careProfiles.get(deviceId) ?? { allergies: [], patchTests: [] };
}

export function setAllergies(deviceId: string, allergies: string[]): void {
  const clean = allergies.map((a) => a.trim().slice(0, 40)).filter(Boolean).slice(0, 10);
  const profile = careProfile(deviceId);
  state.careProfiles.set(deviceId, { ...profile, allergies: clean });
  persist();
}

export function recordPatchTest(deviceId: string, shopId: string): void {
  if (!shopById(shopId)) throw new Error('shop_not_found');
  const profile = careProfile(deviceId);
  const iso = isoDateOf(Date.now());
  const rest = profile.patchTests.filter((pt) => pt.shopId !== shopId);
  state.careProfiles.set(deviceId, { ...profile, patchTests: [...rest, { shopId, iso }] });
  persist();
}

export function setBirthday(deviceId: string, mmdd: string | null): void {
  const profile = careProfile(deviceId);
  if (mmdd) {
    if (!/^\d{2}-\d{2}$/.test(mmdd)) throw new Error('bad_birthday');
    // A German day-first "24-12" must bounce loudly, not store month 24 and
    // fire the birthday club in the wrong fortnight.
    const [mm, dd] = mmdd.split('-').map(Number);
    if (mm < 1 || mm > 12 || dd < 1 || dd > 31) throw new Error('bad_birthday');
  }
  state.careProfiles.set(deviceId, { ...profile, birthday: mmdd || undefined });
  persist();
}

export function setAccessNeeds(deviceId: string, access: AccessNeeds | null): void {
  const profile = careProfile(deviceId);
  const clean = access
    ? {
        wheelchair: access.wheelchair || undefined,
        quiet: access.quiet || undefined,
        extraTime: access.extraTime || undefined,
        writtenOnly: access.writtenOnly || undefined,
        note: access.note?.trim().slice(0, 120) || undefined,
      }
    : undefined;
  const empty = !clean || (!clean.wheelchair && !clean.quiet && !clean.extraTime && !clean.writtenOnly && !clean.note);
  state.careProfiles.set(deviceId, { ...profile, access: empty ? undefined : clean });
  persist();
}


export const BIRTHDAY_WINDOW_DAYS = 14;

/** Is this start inside the person's birthday window? Year-agnostic. */
function birthdayWindow(deviceId: string, startsAt: number): boolean {
  const bd = careProfile(deviceId).birthday;
  if (!bd) return false;
  const [mm, dd] = bd.split('-').map(Number);
  const y = Number(isoDateOf(startsAt).slice(0, 4));
  for (const year of [y - 1, y, y + 1]) {
    const b = dayStart(`${year}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`) + 12 * 36e5;
    if (Math.abs(startsAt - b) <= BIRTHDAY_WINDOW_DAYS * 864e5) return true;
  }
  return false;
}

export function birthdayPerkOf(shopId: string): number {
  return state.birthdayPerks.get(shopId) ?? 0;
}

export function setBirthdayPerk(shopId: string, pct: number): void {
  if (!Number.isInteger(pct) || pct < 0 || pct > 30) throw new Error('bad_percent');
  if (pct > 0) state.birthdayPerks.set(shopId, pct);
  else state.birthdayPerks.delete(shopId);
  persist();
}

export function accessFactsOf(shopId: string): AccessFacts | null {
  return state.accessFacts.get(shopId) ?? null;
}

export function setAccessFacts(shopId: string, facts: AccessFacts | null): void {
  if (!facts || (!facts.stepFree && !facts.wheelchairWC && !facts.quietCorner)) state.accessFacts.delete(shopId);
  else state.accessFacts.set(shopId, facts);
  persist();
}

/** "Do exactly this again" — customer-private, feeds the journal and nudges. */
export function setWouldRepeat(bookingId: string, deviceId: string, on: boolean): Booking {
  const b = state.bookings.get(bookingId);
  if (!b || b.deviceId !== deviceId) throw new Error('not_yours');
  if (b.status !== 'completed') throw new Error('not_completed');
  b.wouldRepeat = on || undefined;
  persist();
  return b;
}

export function patchTestValid(deviceId: string, shopId: string): boolean {
  const pt = careProfile(deviceId).patchTests.find((x) => x.shopId === shopId);
  if (!pt) return false;
  return dayStart(pt.iso) >= Date.now() - PATCH_TEST_VALID_DAYS * 864e5;
}

// ---------------------------------------------------------------------------
// scheduling core batch: resources, gap-selling, drift, consultation-first
// ---------------------------------------------------------------------------

export function resourcesOf(shopId: string): ShopResources | null {
  return state.resources.get(shopId) ?? null;
}

export function setResources(shopId: string, res: ShopResources): void {
  const basins = Math.max(0, Math.min(20, Math.round(res.basins)));
  const colourStations = Math.max(0, Math.min(20, Math.round(res.colourStations)));
  if (basins === 0 && colourStations === 0) state.resources.delete(shopId);
  else state.resources.set(shopId, { basins, colourStations });
  persist();
}

/**
 * How many more simultaneous seats the tracked bottleneck (basin / colour
 * station) can take in this window. Infinity when nothing is tracked for
 * these services. The measure is PEAK concurrency, not overlap count: two
 * back-to-back basin bookings are one basin, not two — and a booking only
 * occupies its resource during its staffRanges, so a released Einwirkzeit
 * gap frees the station for someone else.
 */
function resourceRoom(
  shopId: string,
  services: SeedService[],
  startsAt: number,
  endsAt: number,
  excludeBookingId?: string,
): number {
  const caps = state.resources.get(shopId);
  if (!caps) return Number.POSITIVE_INFINITY;
  const kinds = new Set(services.map((s) => s.resource).filter(Boolean)) as Set<'basin' | 'colour'>;
  if (kinds.size === 0) return Number.POSITIVE_INFINITY;
  const menu = new Map(effectiveServices(shopId).map((s) => [s.id, s]));
  const now = Date.now();
  let room = Number.POSITIVE_INFINITY;
  for (const kind of kinds) {
    const cap = kind === 'basin' ? caps.basins : caps.colourStations;
    if (cap === 0) continue; // not tracked
    const events: Array<[number, number]> = [];
    for (const b of state.bookings.values()) {
      if (b.shopId !== shopId || b.id === excludeBookingId || !bookingBlocks(b, now)) continue;
      if (!b.serviceIds.some((id) => menu.get(id)?.resource === kind)) continue;
      // Prime holds no staffRanges but still sits at a station — full span.
      const ranges = b.staffRanges.length ? b.staffRanges : [{ start: b.startsAt, end: b.endsAt }];
      for (const r of ranges) {
        const s = Math.max(r.start, startsAt);
        const e = Math.min(r.end, endsAt);
        if (s < e) events.push([s, 1], [e, -1]);
      }
    }
    // Ends sort before starts at the same instant: back-to-back ≠ concurrent.
    events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let cur = 0;
    let peak = 0;
    for (const [, d] of events) {
      cur += d;
      if (cur > peak) peak = cur;
    }
    room = Math.min(room, cap - peak);
  }
  return room;
}

/** The peak-concurrency room for a basket in a window, by service ids. */
export function resourceRoomFor(
  shopId: string,
  serviceIds: string[],
  startsAt: number,
  endsAt: number,
): number {
  const shop = shopById(shopId);
  if (!shop) throw new Error('shop_not_found');
  const services = serviceIds
    .map((id) => serviceOf(shop, id))
    .filter((s): s is SeedService => Boolean(s));
  return resourceRoom(shopId, services, startsAt, endsAt);
}

/** Is the bottleneck already at capacity somewhere in this window? */
function resourceConflict(
  shopId: string,
  services: SeedService[],
  startsAt: number,
  endsAt: number,
  excludeBookingId?: string,
): boolean {
  return resourceRoom(shopId, services, startsAt, endsAt, excludeBookingId) < 1;
}

export interface GapWindow {
  staffId: string;
  staffName: string;
  start: number;
  end: number;
  /** the reference of the colour appointment whose Einwirkzeit this is */
  bookingRef: string;
}

/**
 * The Einwirkzeit windows of the day: a colour booking releases its
 * processing gap (staffRanges splits in two), and this lists every such
 * released stretch that is still genuinely free — the classic double-booking
 * a good salon runs on, made visible instead of remembered.
 */
export function gapWindows(shopId: string, isoDate: string): GapWindow[] {
  const dStart = dayStart(isoDate);
  const dEnd = dStart + 24 * 60 * MIN;
  const now = Date.now();
  const team = effectiveStaff(shopId);
  const out: GapWindow[] = [];
  for (const b of state.bookings.values()) {
    if (b.shopId !== shopId || !bookingBlocks(b, now)) continue;
    if (b.startsAt < dStart || b.startsAt >= dEnd) continue;
    if (b.staffRanges.length < 2) continue;
    const gap = { start: b.staffRanges[0].end, end: b.staffRanges[1].start };
    if (gap.end - gap.start < 15 * MIN || gap.end <= now) continue;
    // still free? nothing else of this stylist may sit inside it
    const taken = [...state.bookings.values()].some(
      (o) =>
        o.id !== b.id &&
        o.staffId === b.staffId &&
        bookingBlocks(o, now) &&
        o.staffRanges.some((r) => overlaps(r, gap)),
    );
    if (taken) continue;
    const st = team.find((s) => s.id === b.staffId);
    if (!st) continue;
    out.push({ staffId: st.id, staffName: st.name, start: gap.start, end: gap.end, bookingRef: b.reference });
  }
  return out.sort((a, b) => a.start - b.start);
}

/**
 * How far behind the day is running: confirmed appointments already past
 * their end that nobody marked done. Old ghosts (ended over two hours ago)
 * are forgotten paperwork, not live drift.
 */
export function dayDriftMin(shopId: string): number {
  const now = Date.now();
  let worst = 0;
  for (const b of state.bookings.values()) {
    if (b.shopId !== shopId || b.status !== 'confirmed') continue;
    if (b.endsAt >= now || now - b.endsAt > 2 * 36e5) continue;
    worst = Math.max(worst, now - b.endsAt);
  }
  return Math.min(90, Math.round(worst / 60_000));
}

// --- consultation-first -----------------------------------------------------

export const CONSULT_VALID_DAYS = 180;
export const CONSULT_DURATION_MIN = 10;

/** The shop's free consultation service — created once, on first need. */
export function ensureConsultService(shopId: string): SeedService {
  const id = `svc-consult-${shopId}`;
  const existing = effectiveServices(shopId).find((s) => s.id === id);
  if (existing) return existing;
  const svc: SeedService = {
    id,
    emoji: '💬',
    name: { en: 'Consultation (free)', de: 'Beratung (kostenlos)' },
    durationMin: CONSULT_DURATION_MIN,
    processingGapMin: 0,
    finishMin: 0,
    basePriceCents: 0,
    vatRateBps: 1900,
    dynamicPricing: false,
  };
  state.customServices.set(shopId, [...(state.customServices.get(shopId) ?? []), svc]);
  persist();
  return svc;
}

/** Has this device sat through a consultation (or any completed visit) here recently? */
export function consultDone(deviceId: string, shopId: string): boolean {
  const cutoff = Date.now() - CONSULT_VALID_DAYS * 864e5;
  for (const b of state.bookings.values()) {
    if (b.deviceId !== deviceId || b.shopId !== shopId) continue;
    if (b.status !== 'completed' || b.startsAt < cutoff) continue;
    return true; // a completed visit IS a conversation with the salon
  }
  return false;
}

// ---------------------------------------------------------------------------
// money products batch: 5er-Karten, deals, treatment gifts, groups, membership
// ---------------------------------------------------------------------------

export function packageOffers(shopId: string): PackageOffer[] {
  return state.packageOffers.get(shopId) ?? [];
}

export function savePackageOffer(
  shopId: string,
  offer: { id?: string; serviceId: string; count: number; priceCents: number },
): PackageOffer {
  const svc = effectiveServices(shopId).find((s) => s.id === offer.serviceId);
  if (!svc) throw new Error('service_not_found');
  if (![5, 10].includes(offer.count)) throw new Error('bad_count');
  if (!Number.isInteger(offer.priceCents) || offer.priceCents < 100) throw new Error('bad_price');
  const list = [...packageOffers(shopId)];
  const saved: PackageOffer = { id: offer.id || `po-${state.seq++}`, serviceId: offer.serviceId, count: offer.count, priceCents: offer.priceCents };
  const at = list.findIndex((o) => o.id === saved.id);
  if (at >= 0) list[at] = saved;
  else list.push(saved);
  state.packageOffers.set(shopId, list);
  persist();
  return saved;
}

export function deletePackageOffer(shopId: string, offerId: string): void {
  state.packageOffers.set(shopId, packageOffers(shopId).filter((o) => o.id !== offerId));
  persist();
}

/** Uses left on a card, derived: every live/completed booking that names it. */
export function packageRemaining(pk: OwnedPackage): number {
  const now = Date.now();
  let used = 0;
  for (const b of state.bookings.values()) {
    if (b.packageId !== pk.id) continue;
    // A no-show spends the use: the seat and the stylist hour are gone, and a
    // prepaid card is not a licence to stand people up for free.
    if (b.status === 'completed' || b.status === 'no_show' || bookingBlocks(b, now)) used += 1;
  }
  return Math.max(0, pk.total - used);
}

export function buyPackage(
  shopId: string,
  offerId: string,
  deviceId: string,
  payment?: { method: PaymentMethod; label: string },
): OwnedPackage {
  const offer = packageOffers(shopId).find((o) => o.id === offerId);
  if (!offer) throw new Error('not_found');
  assertSaleAllowed(shopId, payment);
  const pk: OwnedPackage = {
    id: `pk-${state.seq++}-${Date.now().toString(36)}`,
    offerId: offer.id,
    shopId,
    serviceId: offer.serviceId,
    deviceId,
    total: offer.count,
    pricePaidCents: offer.priceCents,
    purchasedAt: Date.now(),
    payment,
  };
  state.packages.set(pk.id, pk);
  persist();
  return pk;
}

export function myPackages(deviceId: string): Array<OwnedPackage & { remaining: number; serviceName: { en: string; de: string }; shopName: string; slug: string }> {
  return [...state.packages.values()]
    .filter((pk) => pk.deviceId === deviceId)
    .map((pk) => {
      const shop = shopById(pk.shopId);
      const svc = shop ? serviceOf(shop, pk.serviceId) : undefined;
      return {
        ...pk,
        remaining: packageRemaining(pk),
        serviceName: svc?.name ?? { en: pk.serviceId, de: pk.serviceId },
        shopName: shop?.name ?? '',
        slug: shop?.slug ?? '',
      };
    })
    .sort((a, b) => b.purchasedAt - a.purchasedAt);
}

/** The liability view: cards sold, uses outstanding, euros of promised work. */
export function packagesForShop(shopId: string): { soldCount: number; outstandingUses: number; outstandingCents: number } {
  let soldCount = 0;
  let outstandingUses = 0;
  let outstandingCents = 0;
  for (const pk of state.packages.values()) {
    if (pk.shopId !== shopId) continue;
    soldCount += 1;
    const rem = packageRemaining(pk);
    outstandingUses += rem;
    outstandingCents += Math.round((pk.pricePaidCents / pk.total) * rem);
  }
  return { soldCount, outstandingUses, outstandingCents };
}

// --- last-minute deal board -------------------------------------------------

export interface Deal {
  shopId: string;
  slug: string;
  shopName: string;
  emoji: string;
  district: string;
  serviceId: string;
  serviceName: { en: string; de: string };
  iso: string;
  start: number;
  priceCents: number;
  basePriceCents: number;
  offPct: number;
}

/**
 * Today's and tomorrow's dead gaps, marketplace-wide: the most-discounted
 * genuinely bookable slot per shop. Nothing invented — these are the same
 * prices the booking grid would show; the board just goes looking for them.
 */
export function lastMinuteDeals(deviceId: string): Deal[] {
  const now = Date.now();
  const out: Deal[] = [];
  for (const shop of allShops()) {
    let best: Deal | null = null;
    // the shop's flagship-ish services: popular first, then the cheapest cut
    const menu = effectiveServices(shop.id).filter((s) => s.basePriceCents > 0);
    const candidates = [...menu].sort((a, b) => Number(b.popular ?? false) - Number(a.popular ?? false)).slice(0, 2);
    for (const svc of candidates) {
      for (let d = 0; d < 2; d++) {
        const iso = addDays(isoDateOf(now), d);
        let slots: ApiSlot[];
        try {
          slots = availability(shop.id, [svc.id], iso, deviceId).slots;
        } catch {
          continue;
        }
        for (const s of slots) {
          if (s.start <= now || s.priceCents >= s.basePriceCents) continue;
          const offPct = Math.round((1 - s.priceCents / s.basePriceCents) * 100);
          if (offPct < 10) continue;
          if (!best || offPct > best.offPct) {
            best = {
              shopId: shop.id,
              slug: shop.slug,
              shopName: shop.name,
              emoji: shop.emoji,
              district: shop.district,
              serviceId: svc.id,
              serviceName: svc.name,
              iso,
              start: s.start,
              priceCents: s.priceCents,
              basePriceCents: s.basePriceCents,
              offPct,
            };
          }
        }
      }
    }
    if (best) out.push(best);
  }
  return out.sort((a, b) => b.offPct - a.offPct).slice(0, 12);
}

// --- gift a treatment -------------------------------------------------------

/** "One balayage at Chroma" — a gift card whose value IS a named service. */
export function giftTreatment(
  shopId: string,
  deviceId: string,
  serviceId: string,
  opts: { toName?: string; fromName?: string; message?: string } = {},
  payment?: { method: PaymentMethod; label: string },
): GiftCard {
  const svc = effectiveServices(shopId).find((s) => s.id === serviceId);
  if (!svc || svc.basePriceCents < GIFT_MIN_CENTS) throw new Error('service_not_found');
  const card = buyGiftCard(shopId, deviceId, svc.basePriceCents, opts, payment);
  card.serviceId = svc.id;
  card.serviceName = svc.name;
  persist();
  return card;
}

// --- group bookings (three to six friends, one act) -------------------------

export const GROUP_MAX = 4;

/**
 * The duo, generalized: N seats at the same minute on N distinct chairs, all
 * through the ordinary hold contract, all rolled back if the group cannot be
 * seated whole. Discounts stay on the organizer's seat only.
 */
export function createGroupHold(input: HoldInput, friendNames: string[]): HoldResult[] {
  const extra = friendNames.map((n) => n.trim()).filter(Boolean);
  if (extra.length === 0) throw new Error('bad_group');
  if (extra.length + 1 > GROUP_MAX) throw new Error('group_too_big');
  if (input.prime) throw new Error('duo_prime');
  const shop = shopById(input.shopId);
  if (!shop) throw new Error('shop_not_found');

  const first = createHold(input);
  const firstBooking = state.bookings.get(first.bookingId)!;
  const results: HoldResult[] = [first];
  const usedStaff = new Set([firstBooking.staffId]);

  const services = input.serviceIds
    .map((id) => serviceOf(shop, id))
    .filter((s): s is SeedService => Boolean(s));
  const timing = aggregate(services);
  const isoDate = isoDateOf(input.startsAt);
  const now = Date.now();

  const partySize = extra.length + 1;
  const rollback = (): never => {
    for (const r of results) deleteBooking(r.bookingId);
    state.idempotency.delete(input.idempotencyKey);
    for (let i = 0; i < extra.length; i++) state.idempotency.delete(`${input.idempotencyKey}-g${i}`);
    const { slots } = availability(input.shopId, input.serviceIds, isoDate, input.deviceId, null);
    throw new SlotTaken(
      slots
        .filter(
          (s) =>
            s.staffIds.length >= partySize &&
            (s.resourceRoom === undefined || s.resourceRoom >= partySize) &&
            s.start !== input.startsAt,
        )
        .slice(0, 6),
    );
  };

  // Same reasoning as the duo: one consent field for the whole party, no way
  // for a friend to sign their own name, so a flagged service refuses the
  // whole group rather than under- or mis-consenting anyone's chair.
  if (consentRequired(input.shopId, input.serviceIds)) {
    for (const r of results) deleteBooking(r.bookingId);
    state.idempotency.delete(input.idempotencyKey);
    throw new Error('duo_consent_required');
  }

  for (let i = 0; i < extra.length; i++) {
    const held = occupancyForBasket(input.startsAt, services, shop.rules);
    let partnerId: string | null = null;
    for (const st of effectiveStaff(input.shopId)) {
      if (usedStaff.has(st.id)) continue;
      const day = staffDayOf(shop, st.id, isoDate, now);
      const fits = day.working.some(
        (w) => input.startsAt >= w.start && input.startsAt + timing.durationMin * MIN <= w.end,
      );
      if (fits && !held.some((h) => day.busy.some((x) => overlaps(h, x)))) {
        partnerId = st.id;
        break;
      }
    }
    if (!partnerId) rollback();
    // The seat contract can still refuse — a basin at capacity, a race — and
    // a partly seated group must dissolve whole, not leave orphan holds.
    let seat: HoldResult;
    try {
      seat = createHold({
        ...input,
        staffId: partnerId,
        guestName: extra[i],
        source: state.bookings.get(results[0].bookingId)?.source,
        guestPhone: undefined,
        guestNote: undefined,
        voucherCode: undefined,
        pointsToSpend: undefined,
        useStampReward: undefined,
        usePackageId: undefined,
        forPersonId: undefined,
        forMinor: undefined,
        guardianName: undefined,
        consentName: undefined,
        skipAutoPerks: true,
        noBookingFee: true, // one booking, one fee
        idempotencyKey: `${input.idempotencyKey}-g${i}`,
      });
    } catch {
      rollback();
      throw new Error('unreachable');
    }
    usedStaff.add(state.bookings.get(seat.bookingId)!.staffId);
    results.push(seat);
  }

  const groupId = first.bookingId;
  for (const r of results) state.bookings.get(r.bookingId)!.duoId = groupId;
  persist();
  return results;
}

// --- membership -------------------------------------------------------------

export function membershipOffer(shopId: string): MembershipOffer | null {
  return state.membershipOffers.get(shopId) ?? null;
}

export function setMembershipOffer(shopId: string, offer: MembershipOffer | null): void {
  if (!offer || offer.priceCents <= 0 || offer.discountPct <= 0) state.membershipOffers.delete(shopId);
  else {
    state.membershipOffers.set(shopId, {
      priceCents: Math.min(20000, Math.round(offer.priceCents)),
      discountPct: Math.min(30, Math.round(offer.discountPct)),
    });
  }
  persist();
}

export function myMembership(deviceId: string, shopId: string): Membership | null {
  return state.memberships.get(`${deviceId}:${shopId}`) ?? null;
}

export function joinMembership(deviceId: string, shopId: string): Membership {
  const offer = membershipOffer(shopId);
  if (!offer) throw new Error('no_offer');
  const ms: Membership = { shopId, deviceId, since: Date.now(), priceCents: offer.priceCents, discountPct: offer.discountPct };
  state.memberships.set(`${deviceId}:${shopId}`, ms);
  persist();
  return ms;
}

export function leaveMembership(deviceId: string, shopId: string): void {
  state.memberships.delete(`${deviceId}:${shopId}`);
  persist();
}

export function membersOfShop(shopId: string): number {
  let n = 0;
  for (const ms of state.memberships.values()) if (ms.shopId === shopId) n += 1;
  return n;
}

// ---------------------------------------------------------------------------
// discovery & ops batch: watches, portfolios, stock, disputes
// ---------------------------------------------------------------------------

export const WATCH_HORIZON_DAYS = 21;

export function addAvailabilityWatch(
  deviceId: string,
  shopId: string,
  serviceId: string,
  staffId: string | null,
  dow: number | null,
): AvailabilityWatch {
  if (!shopById(shopId)) throw new Error('shop_not_found');
  if (dow !== null && (dow < 1 || dow > 7)) throw new Error('bad_dow');
  // Same wish twice is one bell, not two.
  for (const existing of state.watches.values()) {
    if (
      existing.deviceId === deviceId &&
      existing.shopId === shopId &&
      existing.serviceId === serviceId &&
      existing.staffId === staffId &&
      existing.dow === dow
    ) {
      return existing;
    }
  }
  const w: AvailabilityWatch = {
    id: `wa-${state.seq++}-${Date.now().toString(36)}`,
    deviceId,
    shopId,
    serviceId,
    staffId,
    dow,
    createdAt: Date.now(),
  };
  state.watches.set(w.id, w);
  persist();
  return w;
}

export function removeAvailabilityWatch(deviceId: string, watchId: string): void {
  const w = state.watches.get(watchId);
  if (w && w.deviceId === deviceId) {
    state.watches.delete(watchId);
    persist();
  }
}

const watchHitCache = new Map<string, { v: number; hit: { iso: string; start: number } | null }>();

/** The first slot that satisfies the watch, or null. Memoised per stateVersion
 *  because the bell polls this. */
export function watchHit(w: AvailabilityWatch): { iso: string; start: number } | null {
  const cached = watchHitCache.get(w.id);
  if (cached && cached.v === stateVersion) return cached.hit;
  const now = Date.now();
  let hit: { iso: string; start: number } | null = null;
  for (let d = 0; d < WATCH_HORIZON_DAYS && !hit; d++) {
    const iso = addDays(isoDateOf(now), d);
    if (w.dow !== null && isoDow(dayStart(iso) + 12 * 60 * MIN) !== w.dow) continue;
    try {
      const first = availability(w.shopId, [w.serviceId], iso, w.deviceId, w.staffId).slots.find(
        (s) => s.start > now,
      );
      if (first) hit = { iso, start: first.start };
    } catch {
      break; // service archived — the watch is stale, not the day
    }
  }
  watchHitCache.set(w.id, { v: stateVersion, hit });
  return hit;
}

export function myWatches(deviceId: string): Array<
  AvailabilityWatch & {
    shopName: string;
    slug: string;
    staffName: string | null;
    serviceName: { en: string; de: string };
    hit: { iso: string; start: number } | null;
  }
> {
  return [...state.watches.values()]
    .filter((w) => w.deviceId === deviceId)
    .map((w) => {
      const shop = shopById(w.shopId);
      const svc = shop ? serviceOf(shop, w.serviceId) : undefined;
      return {
        ...w,
        shopName: shop?.name ?? '',
        slug: shop?.slug ?? '',
        staffName: w.staffId ? effectiveStaff(w.shopId).find((s) => s.id === w.staffId)?.name ?? null : null,
        serviceName: svc?.name ?? { en: w.serviceId, de: w.serviceId },
        hit: watchHit(w),
      };
    });
}

// --- stylist portfolios -----------------------------------------------------

export const STAFF_PHOTO_MAX = 6;

export function staffPhotos(staffId: string): ShopPhoto[] {
  return state.staffPhotos.get(staffId) ?? [];
}

export function addStaffPhoto(shopId: string, staffId: string, dataUrl: string, caption = ''): ShopPhoto {
  if (!effectiveStaff(shopId).some((s) => s.id === staffId)) throw new Error('not_found');
  if (!dataUrl.startsWith('data:image/')) throw new Error('bad_image');
  const list = staffPhotos(staffId);
  if (list.length >= STAFF_PHOTO_MAX) throw new Error('portfolio_full');
  const photo: ShopPhoto = {
    id: `sp-${state.seq++}-${Date.now().toString(36)}`,
    dataUrl,
    caption: caption.trim().slice(0, 80),
    addedAt: Date.now(),
  };
  state.staffPhotos.set(staffId, [...list, photo]);
  persist();
  return photo;
}

export function deleteStaffPhoto(shopId: string, staffId: string, photoId: string): void {
  if (!effectiveStaff(shopId).some((s) => s.id === staffId)) throw new Error('not_found');
  state.staffPhotos.set(staffId, staffPhotos(staffId).filter((p) => p.id !== photoId));
  persist();
}

// --- back-bar stock ----------------------------------------------------------

export function stockItems(shopId: string): StockItem[] {
  return state.stock.get(shopId) ?? [];
}

export function saveStockItem(
  shopId: string,
  item: { id?: string; name: string; level: number; reorderAt: number; perColourUse?: number },
): StockItem {
  const name = item.name.trim().slice(0, 60);
  if (!name) throw new Error('bad_name');
  const saved: StockItem = {
    id: item.id || `sk-${state.seq++}`,
    name,
    level: Math.max(0, Math.round(item.level)),
    reorderAt: Math.max(0, Math.round(item.reorderAt)),
    perColourUse: item.perColourUse || undefined,
  };
  const list = [...stockItems(shopId)];
  const at = list.findIndex((x) => x.id === saved.id);
  if (at >= 0) list[at] = saved;
  else list.push(saved);
  state.stock.set(shopId, list);
  persist();
  return saved;
}

export function adjustStock(shopId: string, itemId: string, delta: number): void {
  const list = stockItems(shopId);
  if (!list.some((x) => x.id === itemId)) throw new Error('not_found');
  // a fresh array, so a UI holding the old reference actually re-renders
  state.stock.set(
    shopId,
    list.map((x) => (x.id === itemId ? { ...x, level: Math.max(0, x.level + Math.round(delta)) } : x)),
  );
  persist();
}

export function deleteStockItem(shopId: string, itemId: string): void {
  state.stock.set(shopId, stockItems(shopId).filter((x) => x.id !== itemId));
  persist();
}

/** Colour services completed in the last 7 days — the depletion hint's basis. */
export function colourServicesThisWeek(shopId: string): number {
  const cutoff = Date.now() - 7 * 864e5;
  const shop = shopById(shopId);
  if (!shop) return 0;
  let n = 0;
  for (const b of state.bookings.values()) {
    if (b.shopId !== shopId || b.status !== 'completed' || b.startsAt < cutoff) continue;
    if (b.serviceIds.some((id) => serviceOf(shop, id)?.resource === 'colour')) n += 1;
  }
  return n;
}

// --- dispute & remedy center -------------------------------------------------

export function openDispute(
  bookingId: string,
  deviceId: string,
  kind: DisputeKind,
  text: string,
): Dispute {
  const b = state.bookings.get(bookingId);
  if (!b || b.deviceId !== deviceId) throw new Error('not_yours');
  if (!['completed', 'no_show', 'cancelled_by_customer', 'cancelled_by_shop'].includes(b.status)) {
    throw new Error('not_disputable');
  }
  if ([...state.disputes.values()].some((d) => d.bookingId === bookingId && d.status === 'open')) {
    throw new Error('already_open');
  }
  const clean = text.trim().slice(0, 500);
  if (!clean) throw new Error('bad_text');
  const d: Dispute = {
    id: `dp-${state.seq++}-${Date.now().toString(36)}`,
    bookingId,
    shopId: b.shopId,
    deviceId,
    kind,
    text: clean,
    at: Date.now(),
    status: 'open',
  };
  state.disputes.set(d.id, d);
  persist();
  return d;
}

export function disputesForShop(shopId: string): Array<Dispute & { reference: string; guestName: string }> {
  return [...state.disputes.values()]
    .filter((d) => d.shopId === shopId)
    .map((d) => {
      const b = state.bookings.get(d.bookingId);
      return { ...d, reference: b?.reference ?? '—', guestName: b?.guestName ?? '—' };
    })
    .sort((a, b) => Number(a.status === 'resolved') - Number(b.status === 'resolved') || b.at - a.at);
}

export function myDisputes(deviceId: string): Dispute[] {
  return [...state.disputes.values()].filter((d) => d.deviceId === deviceId).sort((a, b) => b.at - a.at);
}

/**
 * The shop answers. 'goodwill' mints the €5 sorry-voucher on the spot;
 * 'redo' is a promise the next booking cashes in person; 'declined' is at
 * least an answer with a reason on the record.
 */
export function resolveDispute(
  shopId: string,
  disputeId: string,
  resolution: { kind: 'redo' | 'goodwill' | 'declined'; note?: string },
): Dispute {
  const d = state.disputes.get(disputeId);
  if (!d || d.shopId !== shopId) throw new Error('not_found');
  if (d.status === 'resolved') return d;
  d.status = 'resolved';
  d.resolution = { kind: resolution.kind, note: resolution.note?.trim().slice(0, 300) || undefined, at: Date.now() };
  if (resolution.kind === 'goodwill') {
    const b = state.bookings.get(d.bookingId);
    if (b && !b.goodwill) {
      // reuse the goodwill mint by faking the window: the card is the point
      let code = '';
      do {
        const part = () =>
          Array.from({ length: 4 }, () => GIFT_ALPHABET[Math.floor(Math.random() * GIFT_ALPHABET.length)]).join('');
        code = `GC-${part()}-${part()}`;
      } while (state.giftCards.has(code));
      state.giftCards.set(code, {
        code,
        shopId: d.shopId,
        initialCents: GOODWILL_CENTS,
        balanceCents: GOODWILL_CENTS,
        buyerDeviceId: d.deviceId,
        fromName: 'Goodwill',
        createdAt: Date.now(),
        redemptions: [],
      });
      b.goodwill = { code, at: Date.now() };
    }
  }
  persist();
  return d;
}

// The demo history has to be written after the module has finished defining
// itself: it reads `effectiveStaff`, which is a const and would still be in its
// temporal dead zone if this ran up beside the localStorage restore. Guarded
// inside, so a restored snapshot carrying real bookings is never overwritten.
if (IS_BROWSER) seedDemoIfEmpty();

/** One waitlist entry by id — the API route needs its owner to check a DELETE. */
export function waitlistEntry(id: string): WaitlistEntry | undefined {
  return state.waitlist.get(id);
}

/** Read-only copies of every booking and gift card, for scripts/db-check.ts. */
export function integritySnapshot(): { bookings: Booking[]; giftCards: GiftCard[] } {
  return {
    bookings: [...state.bookings.values()].map((b) => structuredClone(b)),
    giftCards: [...state.giftCards.values()].map((c) => structuredClone(c)),
  };
}

// ---- automatic payouts (Stripe Connect) -----------------------------------

/**
 * A salon's own Stripe account. Once it can take charges, every online
 * payment for that salon is split at the source: the salon's share lands in
 * its Stripe balance and Stripe pays it out to the salon's bank on its own
 * schedule; the platform keeps only the commission (nothing in the free months).
 */
export interface PayoutAccount {
  accountId: string;
  chargesEnabled: boolean;
  payoutsEnabled: boolean;
  detailsSubmitted: boolean;
  updatedAt: number;
}

export function payoutAccount(shopId: string): PayoutAccount | null {
  return state.payoutAccounts.get(shopId) ?? null;
}

export function setPayoutAccount(shopId: string, acc: Omit<PayoutAccount, 'updatedAt'>): PayoutAccount {
  if (!shopById(shopId)) throw new Error('shop_not_found');
  if (!/^acct_[A-Za-z0-9]+$/.test(acc.accountId)) throw new Error('bad_account');
  const next: PayoutAccount = {
    accountId: acc.accountId,
    chargesEnabled: Boolean(acc.chargesEnabled),
    payoutsEnabled: Boolean(acc.payoutsEnabled),
    detailsSubmitted: Boolean(acc.detailsSubmitted),
    updatedAt: Date.now(),
  };
  state.payoutAccounts.set(shopId, next);
  persist();
  return next;
}

/** Account updates arrive by account id (webhook), not by shop. */
export function shopForPayoutAccount(accountId: string): string | null {
  for (const [shopId, a] of state.payoutAccounts) if (a.accountId === accountId) return shopId;
  return null;
}

/** Commission percent for a charge made on `iso` (YYYY-MM-DD): 0 while StyleNow is free for businesses, and inside the free months. */
export function commissionPctOn(shopId: string, iso: string): number {
  return !state.platform.commissionFrom || iso < commissionFreeUntil(shopId) ? 0 : PLATFORM_COMMISSION_PCT;
}

/** The platform's cut of an online charge, in cents. */
export function applicationFeeCents(shopId: string, amountCents: number, at = Date.now()): number {
  const iso = new Date(at).toISOString().slice(0, 10);
  return Math.round((Math.max(0, amountCents) * commissionPctOn(shopId, iso)) / 100);
}

// ---- company portal ---------------------------------------------------------

export interface CompanyStatementCard {
  code: string;
  initialCents: number;
  balanceCents: number;
  usedCents: number;
  lastUsedAt: number | null;
}

export interface CompanyStatement {
  batches: Array<CorporateBatch & { shopName: string; cards: CompanyStatementCard[] }>;
  totals: { orders: number; cards: number; paidCents: number; faceCents: number; usedCents: number; openCents: number; unusedCards: number };
}

/** Everything a company bought, with each code's live balance — derived, never stored. */
export function companyStatement(deviceId: string): CompanyStatement {
  const batches = myCorporateBatches(deviceId).map((b) => {
    const cards = b.codes.map((code) => {
      const c = state.giftCards.get(code);
      const initial = c?.initialCents ?? b.amountCents;
      const balance = c?.balanceCents ?? 0;
      const last = c?.redemptions.length ? Math.max(...c.redemptions.map((r) => r.at)) : null;
      return { code, initialCents: initial, balanceCents: balance, usedCents: initial - balance, lastUsedAt: last };
    });
    return { ...b, shopName: shopById(b.shopId)?.name ?? b.shopId, cards };
  });
  const all = batches.flatMap((b) => b.cards);
  return {
    batches,
    totals: {
      orders: batches.length,
      cards: all.length,
      paidCents: batches.reduce((n, b) => n + b.paidCents, 0),
      faceCents: all.reduce((n, c) => n + c.initialCents, 0),
      usedCents: all.reduce((n, c) => n + c.usedCents, 0),
      openCents: all.reduce((n, c) => n + c.balanceCents, 0),
      unusedCards: all.filter((c) => c.usedCents === 0).length,
    },
  };
}

// ---- the money rules: who gets what, and when ------------------------------
//
// Online money (card payments and online-bought vouchers) waits on the
// platform's Stripe balance. Only when the visit happened (completed) does
// the salon's share move. Cancelled in time, the guest is refunded from the
// platform and the salon never had it.
//
//   normal price  → salon gets it, minus the commission (none while the platform switch is off)
//   kept fees     → a no-show or late-cancellation fee is split 50/50 with the salon
//   Prime premium → split 50/50 between the salon and StyleNow
//   vouchers      → paid to the salon only for the part actually used;
//                   a balance unused a year after purchase is StyleNow income
//                   (the code still works — if used later, StyleNow pays the salon)

export const PRIME_PLATFORM_SHARE_PCT = 50;
/** The salon's part of a no-show or late-cancellation fee paid online (partner terms, section 10). */
export const FEE_SALON_SHARE_PCT = 50;
export const VOUCHER_BREAKAGE_MONTHS = 12;
const ONLINE_PAY: PaymentMethod[] = ['card', 'paypal', 'apple_pay', 'google_pay', 'sepa'];

export interface SalonPayout {
  /** what reaches the salon */
  cents: number;
  /** what StyleNow keeps (commission + its half of the Prime premium, or its half of a kept fee) */
  platformCents: number;
  /** online money this booking brought in: card + voucher part + a fee taken from the card on file */
  receivedCents: number;
  /** commission owed from earlier pay-at-salon visits, collected out of this payout */
  nettedOwedCents?: number;
  /** the business's part of the card fee, deducted at cost */
  cardFeeCents?: number;
  /** StyleNow's part of the card fee (on its own share) */
  platformFeeCents?: number;
  status: 'pending' | 'sent' | 'held' | 'failed';
  transferId?: string;
  at: number;
}

/** Was this voucher paid online, i.e. is its money sitting with the platform? */
function voucherPaidOnline(code?: string): boolean {
  const c = code ? state.giftCards.get(code) : undefined;
  return Boolean(c?.payment && ONLINE_PAY.includes(c.payment.method));
}

/**
 * What StyleNow earns on one visit, whatever way it was paid:
 *   - guests who came through the salon's own link or QR code: no commission
 *   - guests StyleNow brought: the commission % of the price (0 while the platform switch is off and in the free months)
 *   - the Prime premium: half, either way
 */
export function platformShareCents(b: Booking): number {
  const prime = Math.min(b.quote.primeCents ?? 0, b.quote.totalCents);
  const normal = b.quote.totalCents - prime;
  const iso = new Date(b.startsAt).toISOString().slice(0, 10);
  // Bookings made before the rate was frozen on them fall back to their visit date.
  const pct = isOwnBooking(b) || !state.platform.commissionFrom ? 0 : (b.commissionPct ?? commissionPctOn(b.shopId, iso));
  // The salon always keeps half of the full Prime price; a level discount
  // comes out of StyleNow's half only.
  const list = b.quote.primeListCents ?? prime;
  const salonHalf = Math.round((list * (100 - PRIME_PLATFORM_SHARE_PCT)) / 100);
  return Math.round((normal * pct) / 100) + Math.max(0, prime - salonHalf);
}

/**
 * Card processing (Stripe, EU cards): passed on at cost, never marked up.
 * Each side pays the fee on its own part of the money, so in the free months
 * the business pays the whole card fee and StyleNow pays nothing — and a
 * visit paid at the salon has no card fee at all.
 */
export const CARD_FEE_PCT = 1.5;
export const CARD_FEE_FIXED_CENTS = 25;

export function cardFeeCents(chargedCents: number): number {
  return chargedCents > 0 ? Math.round((chargedCents * CARD_FEE_PCT) / 100) + CARD_FEE_FIXED_CENTS : 0;
}

/** Not turned up, or cancelled by the guest: whatever was kept is a fee. */
function isFeeBooking(b: Booking): boolean {
  return b.status === 'no_show' || b.status === 'cancelled_by_customer';
}

/**
 * The fee StyleNow really holds for a missed or late-cancelled visit: what was
 * kept of an online payment or an online-bought voucher, plus what was taken
 * from the card on file. A fee nobody paid is no money, so it is not in here.
 */
export function feeHeldCents(b: Booking): number {
  if (!isFeeBooking(b)) return 0;
  const paidOnline = Boolean(b.payment && ONLINE_PAY.includes(b.payment.method));
  // Never more than the booking may keep: a refund that has not gone out yet is still the guest's.
  const kept = b.stripe ? Math.min(b.paidCents, b.stripe.chargedCents - b.stripe.refundedCents) : paidOnline ? b.paidCents : 0;
  const card = b.voucherCode && voucherPaidOnline(b.voucherCode) ? state.giftCards.get(b.voucherCode) : undefined;
  const voucher = card ? card.redemptions.filter((r) => r.reference === b.reference).reduce((n, r) => n + r.cents, 0) : 0;
  return Math.max(0, kept) + Math.max(0, voucher) + (b.feeCharge?.status === 'paid' ? b.feeCharge.cents : 0);
}

/** The salon's half of that fee, before the card fee; StyleNow keeps the rest. */
export function salonFeeCents(b: Booking): number {
  return Math.round((feeHeldCents(b) * FEE_SALON_SHARE_PCT) / 100);
}

/** The split of the online money for one booking. Pure — derived, never guessed. */
export function computeSalonPayout(b: Booking): Omit<SalonPayout, 'status' | 'at' | 'transferId'> {
  if (isFeeBooking(b)) {
    const held = feeHeldCents(b);
    if (held <= 0) return { cents: 0, platformCents: 0, receivedCents: 0 };
    const half = salonFeeCents(b);
    const cardFee = cardFeeCents(b.stripe?.chargedCents ?? 0) + (b.feeCharge?.status === 'paid' ? cardFeeCents(b.feeCharge.cents) : 0);
    const own = Math.min(half, Math.round((cardFee * half) / held));
    return { cents: half - own, platformCents: held - half, receivedCents: held, ...(cardFee ? { cardFeeCents: own, platformFeeCents: cardFee - own } : {}) };
  }
  const card = b.stripe ? Math.max(0, b.stripe.chargedCents - b.stripe.refundedCents) : 0;
  const voucher = voucherPaidOnline(b.voucherCode) ? b.giftCents ?? 0 : 0;
  const received = card + voucher;
  if (received <= 0) return { cents: 0, platformCents: 0, receivedCents: 0 };
  // Once the visit is completed the share is fixed; a held payout released later must not be re-priced.
  const platformCents = Math.min(received, b.commission?.shareCents ?? platformShareCents(b));
  const salonGross = received - platformCents;
  // Stripe keeps its fee on the full charge, even after a partial refund.
  const fee = cardFeeCents(b.stripe?.chargedCents ?? 0);
  const salonFee = fee ? Math.min(salonGross, Math.round((fee * salonGross) / received)) : 0;
  return { cents: salonGross - salonFee, platformCents, receivedCents: received, ...(fee ? { cardFeeCents: salonFee, platformFeeCents: fee - salonFee } : {}) };
}

/**
 * At completion: fix StyleNow's share. What the online money cannot cover
 * (a pay-at-salon visit, a deposit-only booking) is owed by the salon and
 * netted from its next payout.
 */
function accrueCommission(b: Booking): void {
  if (b.commission) return;
  const share = platformShareCents(b);
  const fromOnline = computeSalonPayout(b).platformCents;
  const owed = Math.max(0, share - fromOnline);
  b.commission = { shareCents: share, fromOnlineCents: fromOnline, owedCents: owed };
  if (owed > 0) state.commissionOwed.set(b.shopId, (state.commissionOwed.get(b.shopId) ?? 0) + owed);
}

/** Commission on pay-at-salon visits not yet collected from this salon. */
export function commissionOwedBy(shopId: string): number {
  return state.commissionOwed.get(shopId) ?? 0;
}

/**
 * Called once the visit happened, or once a no-show or late-cancellation fee
 * is settled. Returns the payout to send, or null when nothing is owed (paid
 * at the salon, cancelled in time) or the fee is still being collected.
 */
export function preparePayout(bookingId: string): SalonPayout | null {
  const b = state.bookings.get(bookingId);
  if (!b) throw new Error('not_found');
  if (b.status !== 'completed' && !isFeeBooking(b)) return null;
  if (b.feeCharge?.status === 'pending' || b.feeCharge?.status === 'failed') return null;
  if (b.payout && b.payout.status !== 'failed' && b.payout.status !== 'held') return b.payout;
  const split = computeSalonPayout(b);
  if (split.receivedCents <= 0) return null;
  const acct = state.payoutAccounts.get(b.shopId);
  // Collect commission still owed from pay-at-salon visits out of this payout.
  const already = b.payout?.nettedOwedCents ?? 0;
  const owed = commissionOwedBy(b.shopId);
  const net = already > 0 ? already : Math.min(owed, split.cents);
  if (net > 0 && already === 0) state.commissionOwed.set(b.shopId, owed - net);
  b.payout = {
    ...split,
    cents: split.cents - net,
    platformCents: split.platformCents + net,
    nettedOwedCents: net || undefined,
    status: acct?.payoutsEnabled ? 'pending' : 'held',
    at: Date.now(),
    transferId: b.payout?.transferId,
  };
  persist();
  return b.payout;
}

/**
 * The salon gave the fee back to the guest: its half goes back too. Clears the
 * payout and returns the transfer to reverse, if money had already moved.
 */
export function takeBackFeePayout(bookingId: string): { transferId: string; cents: number } | null {
  const b = state.bookings.get(bookingId);
  if (!b?.payout || !isFeeBooking(b)) return null;
  const p = b.payout;
  // Commission collected out of this payout is open again.
  if (p.nettedOwedCents) oweCommission(b.shopId, p.nettedOwedCents);
  delete b.payout;
  persist();
  return p.status === 'sent' && p.transferId && p.cents > 0 ? { transferId: p.transferId, cents: p.cents } : null;
}

/** Money the salon owes StyleNow; collected from its next payout. */
export function oweCommission(shopId: string, cents: number): void {
  state.commissionOwed.set(shopId, commissionOwedBy(shopId) + cents);
  persist();
}

export function markPayout(bookingId: string, result: { status: 'sent' | 'failed' | 'held'; transferId?: string }): void {
  const b = state.bookings.get(bookingId);
  if (!b?.payout) return;
  b.payout.status = result.status;
  if (result.transferId) b.payout.transferId = result.transferId;
  b.payout.at = Date.now();
  persist();
}

/** Payouts waiting for a salon to finish connecting (or a failed transfer to retry). */
export function waitingPayouts(shopId: string): Booking[] {
  return [...state.bookings.values()].filter(
    (b) => b.shopId === shopId && (b.payout?.status === 'held' || b.payout?.status === 'failed'),
  );
}

/** Admin view: online-bought vouchers unused a year after purchase → StyleNow income. */
export function voucherBreakage(now = Date.now()): { cards: number; cents: number; byShop: Array<{ shopId: string; cents: number }> } {
  const byShop = new Map<string, number>();
  let cards = 0;
  for (const c of state.giftCards.values()) {
    if (!voucherPaidOnline(c.code) || c.balanceCents <= 0) continue;
    const d = new Date(c.createdAt);
    d.setUTCMonth(d.getUTCMonth() + VOUCHER_BREAKAGE_MONTHS);
    if (d.getTime() > now) continue;
    cards++;
    byShop.set(c.shopId, (byShop.get(c.shopId) ?? 0) + c.balanceCents);
  }
  const list = [...byShop].map(([shopId, cents]) => ({ shopId, cents }));
  return { cards, cents: list.reduce((n, x) => n + x.cents, 0), byShop: list };
}

// ---- sales leads -------------------------------------------------------------
//
// Salons we would like on the platform. A lead is a private sales record —
// it never becomes a public page by itself; the salon signs up through the
// invite link (/partner?lead=…), which pre-fills the form with these details.

export type LeadStatus = 'new' | 'contacted' | 'interested' | 'invited' | 'signed_up' | 'declined' | 'closed';
export const LEAD_STATUSES: LeadStatus[] = ['new', 'contacted', 'interested', 'invited', 'signed_up', 'declined', 'closed'];

export interface Lead {
  id: string;
  name: string;
  category: string;
  street: string;
  postcode: string;
  district: string;
  city: string;
  phone: string;
  email: string;
  website: string;
  instagram: string;
  ownerName: string;
  openingHours: string;
  lat?: number;
  lon?: number;
  source: string;
  status: LeadStatus;
  note: string;
  createdAt: number;
  updatedAt: number;
  shopId?: string;
}

const LEAD_FIELDS = ['name', 'category', 'street', 'postcode', 'district', 'city', 'phone', 'email', 'website', 'instagram', 'ownerName', 'openingHours', 'source', 'note'] as const;

function leadKey(name: string, street: string): string {
  return `${name}|${street}`.toLowerCase().replace(/[^a-z0-9äöüß|]/g, '');
}

/**
 * Import or update leads (CSV/JSON rows). Matched on external id, else on
 * name + street, so re-importing an enriched list updates instead of duplicating.
 * A status set by sales is never overwritten by an import.
 */
export function importLeads(rows: Array<Record<string, unknown>>): { added: number; updated: number; skipped: number } {
  let added = 0, updated = 0, skipped = 0;
  const byKey = new Map([...state.leads.values()].map((l) => [leadKey(l.name, l.street), l]));
  for (const raw of rows.slice(0, 5000)) {
    const val = (k: string) => (typeof raw[k] === 'string' ? (raw[k] as string).trim().slice(0, k === 'note' ? 500 : 200) : typeof raw[k] === 'number' ? String(raw[k]) : '');
    const name = val('name');
    if (!name) { skipped++; continue; }
    const extId = val('id') || val('osm');
    const existing = (extId && state.leads.get(extId)) || byKey.get(leadKey(name, val('street')));
    const now = Date.now();
    const patch: Partial<Lead> = {};
    for (const f of LEAD_FIELDS) {
      const v = val(f) || (f === 'ownerName' ? val('owner_name') : f === 'openingHours' ? val('opening_hours') : '');
      if (v) (patch as Record<string, string>)[f] = v;
    }
    const lat = Number(raw.lat), lon = Number(raw.lon);
    if (existing) {
      Object.assign(existing, patch, { updatedAt: now });
      if (Number.isFinite(lat) && Number.isFinite(lon)) Object.assign(existing, { lat, lon });
      if (raw.status === 'closed' && existing.status === 'new') existing.status = 'closed';
      updated++;
    } else {
      const id = extId || `lead-${state.seq++}-${now.toString(36)}`;
      const lead: Lead = {
        id, name, category: '', street: '', postcode: '', district: '', city: 'Hamburg', phone: '', email: '', website: '',
        instagram: '', ownerName: '', openingHours: '', source: 'import', note: '',
        ...patch,
        ...(Number.isFinite(lat) && Number.isFinite(lon) ? { lat, lon } : {}),
        status: raw.status === 'closed' ? 'closed' : 'new',
        createdAt: now, updatedAt: now,
      };
      state.leads.set(id, lead);
      byKey.set(leadKey(lead.name, lead.street), lead);
      added++;
    }
  }
  persist();
  return { added, updated, skipped };
}

export function allLeads(): Lead[] {
  return [...state.leads.values()].sort((a, b) => a.district.localeCompare(b.district) || a.name.localeCompare(b.name));
}

export function leadById(id: string): Lead | null {
  return state.leads.get(id) ?? null;
}

export function updateLead(id: string, patch: { status?: LeadStatus; note?: string }): Lead {
  const l = state.leads.get(id);
  if (!l) throw new Error('lead_not_found');
  if (patch.status !== undefined) {
    if (!LEAD_STATUSES.includes(patch.status)) throw new Error('bad_status');
    l.status = patch.status;
  }
  if (patch.note !== undefined) l.note = String(patch.note).slice(0, 500);
  l.updatedAt = Date.now();
  persist();
  return l;
}

export function deleteLead(id: string): void {
  if (!state.leads.delete(id)) throw new Error('lead_not_found');
  persist();
}

/** What the invite link may pre-fill — business contact details only. */
export function leadPrefill(id: string): Pick<Lead, 'name' | 'category' | 'street' | 'postcode' | 'city' | 'phone' | 'email' | 'website' | 'instagram' | 'ownerName'> | null {
  const l = state.leads.get(id);
  if (!l || l.status === 'signed_up' || l.status === 'declined') return null;
  const { name, category, street, postcode, city, phone, email, website, instagram, ownerName } = l;
  return { name, category, street, postcode, city, phone, email, website, instagram, ownerName };
}

// ---- accounts (server mode) -------------------------------------------------
//
// The engine only stores what the server decided: the password hash is made
// with scrypt in the auth routes (node:crypto), tokens are stored hashed, and
// none of this is ever sent to a browser.

export interface Account {
  id: string;
  email: string;
  passHash: string; // scrypt$N$salt$hash
  /** the device id this account's bookings live under — follows the login to every device */
  deviceId: string;
  profile: Record<string, unknown>;
  emailVerified: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface AuthToken {
  email: string;
  kind: 'reset' | 'verify';
  expiresAt: number;
}

export function accountByEmail(email: string): Account | null {
  return state.accounts.get(email.trim().toLowerCase()) ?? null;
}

export function createAccount(email: string, passHash: string, deviceId: string, profile: Record<string, unknown>): Account {
  const key = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(key)) throw new Error('bad_email');
  if (state.accounts.has(key)) throw new Error('email_taken');
  const now = Date.now();
  const acc: Account = { id: `acc-${state.seq++}-${now.toString(36)}`, email: key, passHash, deviceId, profile: { ...profile, email: key }, emailVerified: false, createdAt: now, updatedAt: now };
  state.accounts.set(key, acc);
  persist();
  return acc;
}

export function updateAccount(email: string, patch: { passHash?: string; profile?: Record<string, unknown>; emailVerified?: boolean }): Account {
  const acc = accountByEmail(email);
  if (!acc) throw new Error('account_not_found');
  if (patch.passHash) acc.passHash = patch.passHash;
  if (patch.profile) acc.profile = { ...acc.profile, ...patch.profile, email: acc.email };
  if (patch.emailVerified !== undefined) acc.emailVerified = patch.emailVerified;
  acc.updatedAt = Date.now();
  persist();
  return acc;
}

export function deleteAccountRecord(email: string): void {
  state.accounts.delete(email.trim().toLowerCase());
  for (const [k, t] of state.authTokens) if (t.email === email) state.authTokens.delete(k);
  persist();
}

export function storeAuthToken(hash: string, t: AuthToken): void {
  const now = Date.now();
  for (const [k, v] of state.authTokens) if (v.expiresAt < now) state.authTokens.delete(k);
  state.authTokens.set(hash, t);
  persist();
}

/** One use only: the token is gone the moment it is read. */
export function takeAuthToken(hash: string, kind: AuthToken['kind']): AuthToken | null {
  const t = state.authTokens.get(hash);
  if (!t || t.kind !== kind) return null;
  state.authTokens.delete(hash);
  persist();
  return t.expiresAt >= Date.now() ? t : null;
}

/** A random secret created once and kept with the data, unless the env provides one. */
export function serverSecret(make: () => string): string {
  if (!state.serverSecret) {
    state.serverSecret = make();
    persist();
  }
  return state.serverSecret;
}

// ---- booking events (emails, SMS) ---------------------------------------------
//
// The engine announces what happened; the server decides how to tell people.
// Listeners must never throw into the engine — a failed email cannot undo a
// booking — so every call is wrapped.

export type BookingEvent = 'confirmed' | 'cancelled' | 'moved';
type BookingListener = (event: BookingEvent, b: Booking) => void;
const listenerHolder = globalThis as typeof globalThis & { __stylenowBookingListeners?: BookingListener[] };

export function onBookingEvent(fn: BookingListener): void {
  (listenerHolder.__stylenowBookingListeners ??= []).push(fn);
}

function emitBookingEvent(event: BookingEvent, b: Booking): void {
  for (const fn of listenerHolder.__stylenowBookingListeners ?? []) {
    try {
      fn(event, b);
    } catch {
      /* never let a notifier break the engine */
    }
  }
}

type MessageListener = (shopId: string, customerKey: string, msg: Message) => void;
const msgHolder = globalThis as typeof globalThis & { __stylenowMessageListeners?: MessageListener[] };

export function onMessageEvent(fn: MessageListener): void {
  (msgHolder.__stylenowMessageListeners ??= []).push(fn);
}

function emitMessageEvent(shopId: string, customerKey: string, msg: Message): void {
  for (const fn of msgHolder.__stylenowMessageListeners ?? []) {
    try {
      fn(shopId, customerKey, msg);
    } catch {
      /* never let a notifier break the engine */
    }
  }
}

/** Confirmed visits starting within `withinMs` that have not had their reminder. */
export function bookingsDueReminder(now = Date.now(), withinMs = 24 * 36e5, minLeadMs = 2 * 36e5): Booking[] {
  return [...state.bookings.values()].filter(
    (b) => b.status === 'confirmed' && !b.remindedAt && b.startsAt > now + minLeadMs && b.startsAt <= now + withinMs && (b.guestEmail || b.guestPhone || hasPushFor([b.deviceId])),
  );
}

export function markReminded(bookingId: string): void {
  const b = state.bookings.get(bookingId);
  if (!b) return;
  b.remindedAt = Date.now();
  persist();
}

/** Where the salon wants booking alerts: its sign-up email, else the owner's login email. */
export function shopContactEmail(shopId: string): string | null {
  for (const app of state.applications.values()) {
    if (app.shopId !== shopId) continue;
    const email = (app.data.business as Record<string, unknown> | undefined)?.email;
    if (typeof email === 'string' && email.includes('@')) return email;
  }
  const owner = state.shopOwners.get(shopId);
  return owner && owner.includes('@') ? owner : null;
}

// ---- staff logins ---------------------------------------------------------------
//
// A team member signs in with their own email and sees their own day. They are
// not owners: the server lets them use only the My-day routes, for their own
// staff id.

export interface StaffLogin {
  email: string;
  staffId: string;
  grantedAt: number;
}

export function staffLoginsFor(shopId: string): StaffLogin[] {
  return state.staffLogins.get(shopId) ?? [];
}

export function grantStaffLogin(shopId: string, email: string, staffId: string): StaffLogin {
  const key = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(key)) throw new Error('bad_email');
  if (!effectiveStaff(shopId).some((m) => m.id === staffId)) throw new Error('staff_not_found');
  const list = staffLoginsFor(shopId).filter((l) => l.email !== key && l.staffId !== staffId);
  const login: StaffLogin = { email: key, staffId, grantedAt: Date.now() };
  state.staffLogins.set(shopId, [...list, login]);
  persist();
  return login;
}

export function revokeStaffLogin(shopId: string, email: string): void {
  const key = email.trim().toLowerCase();
  state.staffLogins.set(shopId, staffLoginsFor(shopId).filter((l) => l.email !== key));
  persist();
}

/** The staff seat this email holds at this shop, or null. */
export function staffLoginOf(shopId: string, email: string): StaffLogin | null {
  const key = email.trim().toLowerCase();
  return staffLoginsFor(shopId).find((l) => l.email === key) ?? null;
}

/** Every shop where this email may sign in as staff. */
export function staffShopsFor(email: string): Array<{ shopId: string; staffId: string }> {
  const key = email.trim().toLowerCase();
  const out: Array<{ shopId: string; staffId: string }> = [];
  for (const [shopId, list] of state.staffLogins) for (const l of list) if (l.email === key) out.push({ shopId, staffId: l.staffId });
  return out;
}

// ---- the salon's country (cash-register rules differ per country) ------------

/**
 * ISO country code of a salon. Sign-ups may name one (business.country or the
 * first location's country); everything else on StyleNow today is German.
 */
export function shopCountry(shopId: string): string {
  for (const app of state.applications.values()) {
    if (app.shopId !== shopId) continue;
    const biz = (app.data.business ?? {}) as Record<string, unknown>;
    const loc = (Array.isArray(app.data.locations) ? app.data.locations[0] : {}) as Record<string, unknown>;
    const c = typeof biz.country === 'string' ? biz.country : typeof loc?.country === 'string' ? loc.country : '';
    if (/^[A-Za-z]{2}$/.test(c)) return c.toUpperCase();
  }
  return 'DE';
}

// ---- salon invites salon ------------------------------------------------------
//
// A salon shares its invite link (/partner?salon_ref=SAL-XXXXXX). When the
// invited salon goes live, the inviter earns 1 more commission-free month
// (no limit) and the newcomer 1 extra month. Free months cost nothing
// today and salons recruiting salons is the cheapest growth there is.

export const SALON_REF_BONUS_MONTHS = 1;
export const SALON_REF_WELCOME_MONTHS = 1;

export interface SalonReferral {
  referrerShopId: string;
  newShopId: string;
  at: number;
  credited: boolean;
}

/** A short, stable invite code per salon (no secrets in it). */
export function salonReferralCode(shopId: string): string {
  let h = 2166136261;
  for (const ch of shopId) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  const A = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += A[h % A.length];
    h = Math.floor(h / A.length) + (i + 1) * 7919;
  }
  return `SAL-${code}`;
}

export function shopForSalonReferralCode(code: string): string | null {
  const c = code.trim().toUpperCase();
  if (!/^SAL-[A-Z0-9]{6}$/.test(c)) return null;
  return allShops().find((s) => salonReferralCode(s.id) === c)?.id ?? null;
}

function creditSalonReferral(app: ShopApplication, newShopId: string, newOwnerKey: string): void {
  const code = typeof app.data.salonRef === 'string' ? app.data.salonRef : '';
  const referrer = code ? shopForSalonReferralCode(code) : null;
  if (!referrer || referrer === newShopId) return;
  // No inviting yourself: the same owner opening a second salon earns nothing.
  if (isShopOwner(referrer, newOwnerKey)) return;
  if (state.salonReferrals.some((r) => r.newShopId === newShopId)) return;
  const had = state.bonusFreeMonths.get(referrer) ?? 0;
  const add = SALON_REF_BONUS_MONTHS; // no limit: every salon brought in earns its months
  state.bonusFreeMonths.set(referrer, had + add);
  state.bonusFreeMonths.set(newShopId, (state.bonusFreeMonths.get(newShopId) ?? 0) + SALON_REF_WELCOME_MONTHS);
  state.salonReferrals.push({ referrerShopId: referrer, newShopId, at: Date.now(), credited: add > 0 });
}

/** The salon's invite stats for its dashboard. */
export function salonReferralStats(shopId: string): { code: string; invited: number; bonusMonths: number; freeUntil: string | null } {
  return {
    code: salonReferralCode(shopId),
    invited: state.salonReferrals.filter((r) => r.referrerShopId === shopId).length,
    bonusMonths: state.bonusFreeMonths.get(shopId) ?? 0,
    freeUntil: state.platform.commissionFrom ? commissionFreeUntil(shopId) : null, // null: nobody pays a commission
  };
}

/** Public: who is inviting (for the "invited by …" banner on the sign-up page). */
export function salonReferrerName(code: string): string | null {
  const id = shopForSalonReferralCode(code);
  return id ? shopById(id)?.name ?? null : null;
}

// ---- customer levels -------------------------------------------------------------

/**
 * Levels are earned with points: 1 per completed visit at any salon or
 * business on StyleNow, 3 per friend who completes 3 visits within 90 days.
 * Only the last 12 months count, so a customer who stops visiting slides
 * down. Derived from bookings every time — nothing to drift.
 */
export type LevelId = 'member' | 'silver' | 'gold' | 'platinum' | 'diamond';
export const POINTS_PER_VISIT = 1;
export const POINTS_PER_FRIEND = 3;
/** A customer who brings their favourite business onto StyleNow. */
export const POINTS_PER_BUSINESS = 5;
export const CUSTOMER_LEVELS: Array<{ id: LevelId; minPoints: number; rank: number; primeDiscountPct: number; emoji: string }> = [
  { id: 'member', minPoints: 0, rank: 0, primeDiscountPct: 0, emoji: '' },
  { id: 'silver', minPoints: 3, rank: 1, primeDiscountPct: 0, emoji: '🥈' },
  { id: 'gold', minPoints: 10, rank: 2, primeDiscountPct: 0, emoji: '🥇' },
  { id: 'platinum', minPoints: 25, rank: 3, primeDiscountPct: 25, emoji: '💠' },
  { id: 'diamond', minPoints: 50, rank: 4, primeDiscountPct: 50, emoji: '💎' },
];

/** Points only count for this long: stop visiting and the level slides down. */
export const POINTS_WINDOW_DAYS = 365;

/** Completed visits by this person in the last 12 months, at any salon or business. */
export function completedVisits(deviceId: string, now = Date.now()): number {
  const since = now - POINTS_WINDOW_DAYS * 864e5;
  let n = 0;
  for (const b of state.bookings.values()) {
    if (b.deviceId !== deviceId || b.status !== 'completed') continue;
    const at = b.completedAt ?? b.startsAt; // when the visit was marked done
    if (at >= since && at <= now) n++;
  }
  return n;
}

/** Friends brought in during the last 12 months (all-time when `allTime`). */
export function referralCount(deviceId: string, now = Date.now(), allTime = false): number {
  const since = now - POINTS_WINDOW_DAYS * 864e5;
  return state.referralWins.filter((w) => w.referrer === deviceId && (allTime || w.at >= since)).length;
}

export function customerLevel(deviceId: string, now = Date.now()): (typeof CUSTOMER_LEVELS)[number] & { referrals: number; visits: number; businesses: number; points: number; next: (typeof CUSTOMER_LEVELS)[number] | null; pending: Array<{ visits: number; daysLeft: number }> } {
  const referrals = referralCount(deviceId, now);
  const visits = completedVisits(deviceId, now);
  const businesses = businessInviteCount(deviceId, now);
  const points = visits * POINTS_PER_VISIT + referrals * POINTS_PER_FRIEND + businesses * POINTS_PER_BUSINESS;
  let lvl = CUSTOMER_LEVELS[0];
  for (const l of CUSTOMER_LEVELS) if (points >= l.minPoints) lvl = l;
  const next = CUSTOMER_LEVELS.find((l) => l.minPoints > points) ?? null;
  return { ...lvl, referrals, visits, businesses, points, next, pending: pendingReferrals(deviceId, now) };
}

/** A friend counts once they complete this many visits (any business)… */
export const FRIEND_VISITS_NEEDED = 3;
/** …within this many days of their first completed visit. */
export const FRIEND_WINDOW_DAYS = 90;

function friendVisitTimes(friend: string): number[] {
  const t: number[] = [];
  for (const b of state.bookings.values()) if (b.deviceId === friend && b.status === 'completed') t.push(b.completedAt ?? b.startsAt);
  return t.sort((a, b) => a - b);
}

function referrerOf(friend: string): string | undefined {
  for (const b of state.bookings.values()) if (b.deviceId === friend && b.referredBy && b.referredBy !== friend) return b.referredBy;
  return undefined;
}

/** Friends this person invited who are still on their way to 3 visits in 90 days. */
export function pendingReferrals(deviceId: string, now = Date.now()): Array<{ visits: number; daysLeft: number }> {
  const out: Array<{ visits: number; daysLeft: number }> = [];
  const friends = new Set<string>();
  for (const b of state.bookings.values()) if (b.referredBy === deviceId && b.deviceId !== deviceId) friends.add(b.deviceId);
  for (const f of friends) {
    if (state.referralWins.some((w) => w.friend === f)) continue;
    const times = friendVisitTimes(f);
    if (!times.length) {
      out.push({ visits: 0, daysLeft: FRIEND_WINDOW_DAYS });
      continue;
    }
    const end = times[0] + FRIEND_WINDOW_DAYS * 864e5;
    if (now > end) continue; // window missed — this invite has expired
    out.push({ visits: times.filter((t) => t <= end).length, daysLeft: Math.ceil((end - now) / 864e5) });
  }
  return out;
}

/** At completion: credit the inviter once the friend reaches 3 visits within 90 days of their first. */
function creditReferral(b: Booking): void {
  const friend = b.deviceId;
  if (state.referralWins.some((w) => w.friend === friend)) return;
  const referrer = referrerOf(friend);
  if (!referrer) return;
  const times = friendVisitTimes(friend);
  if (times.length < FRIEND_VISITS_NEEDED) return;
  const end = times[0] + FRIEND_WINDOW_DAYS * 864e5;
  if (times.filter((t) => t <= end).length < FRIEND_VISITS_NEEDED) return;
  state.referralWins.push({ referrer, friend, at: Date.now() });
}

/** Businesses this customer brought onto StyleNow in the last 12 months (all-time when `allTime`). */
export function businessInviteCount(deviceId: string, now = Date.now(), allTime = false): number {
  const since = now - POINTS_WINDOW_DAYS * 864e5;
  return state.bizInviteWins.filter((w) => w.referrer === deviceId && (allTime || w.at >= since)).length;
}

/**
 * At approval: a business that signed up through a customer's invite link
 * (/partner?cust_ref=REF-…) earns that customer points. Not for inviting your
 * own business, and once per business.
 */
function creditBusinessInvite(app: ShopApplication, shopId: string, ownerKey: string): void {
  const code = typeof app.data.custRef === 'string' ? app.data.custRef.trim().toUpperCase() : '';
  const referrer = code ? state.referralCodes.get(code) : undefined;
  if (!referrer || referrer === ownerKey || referrer === app.deviceId) return;
  if (state.bizInviteWins.some((w) => w.shopId === shopId)) return;
  state.bizInviteWins.push({ referrer, shopId, at: Date.now() });
}

// ---- salon badges (derived, never set by hand) --------------------------------------

export type BadgeId = 'top_rated' | 'reliable' | 'regulars' | 'multilingual' | 'community';
export const SALON_BADGES: Record<BadgeId, string> = {
  top_rated: '⭐',
  reliable: '✅',
  regulars: '🔁',
  multilingual: '🌍',
  community: '🤝',
};

export function shopBadges(shopId: string, now = Date.now()): BadgeId[] {
  const shop = shopById(shopId);
  if (!shop) return [];
  const out: BadgeId[] = [];
  if (shop.ratingAvg >= 4.7 && shop.ratingCount >= 20) out.push('top_rated');
  // Reliable: over the last 90 days the salon (almost) never cancelled on a guest.
  const since = now - 90 * 864e5;
  let booked = 0;
  let shopCancelled = 0;
  const visits = new Map<string, number>();
  for (const b of state.bookings.values()) {
    if (b.shopId !== shopId || b.startsAt < since || b.startsAt > now) continue;
    if (b.status === 'hold' || b.status === 'pending_payment') continue;
    booked++;
    if (b.status === 'cancelled_by_shop') shopCancelled++;
    if (b.status === 'completed') visits.set(b.deviceId, (visits.get(b.deviceId) ?? 0) + 1);
  }
  if (booked >= 20 && shopCancelled / booked <= 0.02) out.push('reliable');
  // Loved by regulars: at least 35 % of guests came back within 90 days.
  if (visits.size >= 15 && [...visits.values()].filter((n) => n >= 2).length / visits.size >= 0.35) out.push('regulars');
  if ((shop.languagesSpoken ?? []).length >= 3) out.push('multilingual');
  if (state.salonReferrals.filter((r) => r.referrerShopId === shopId).length >= 3) out.push('community');
  return out;
}

// ---- push notifications (web push + native apps) -------------------------------

export type PushCategory = 'bookings' | 'reminders' | 'messages' | 'news';
export const PUSH_CATEGORIES: PushCategory[] = ['bookings', 'reminders', 'messages', 'news'];
export interface PushSub {
  id: string; // the web endpoint, or the native device token
  kind: 'web' | 'fcm' | 'apns';
  owners: string[]; // account email / device ids that may receive on this device
  keys?: { p256dh: string; auth: string }; // web only
  prefs: Record<PushCategory, boolean>;
  lang: string;
  createdAt: number;
}

/** "news" (offers, level-ups from campaigns) is opt-in; the service ones are on. */
export const DEFAULT_PUSH_PREFS: Record<PushCategory, boolean> = { bookings: true, reminders: true, messages: true, news: false };

function cleanPrefs(p: unknown): Record<PushCategory, boolean> {
  const src = (p && typeof p === 'object' ? p : {}) as Record<string, unknown>;
  const out = { ...DEFAULT_PUSH_PREFS };
  for (const c of PUSH_CATEGORIES) if (typeof src[c] === 'boolean') out[c] = src[c] as boolean;
  return out;
}

/** Register (or refresh) a device. Owners merge, so logging in later adds the account. */
export function savePushSub(input: { id: string; kind: PushSub['kind']; owners: string[]; keys?: PushSub['keys']; prefs?: unknown; lang?: string }): PushSub {
  const id = String(input.id ?? '').slice(0, 1000);
  if (!id) throw new Error('bad_subscription');
  if (input.kind === 'web' && (!/^https:\/\//.test(id) || !input.keys?.p256dh || !input.keys?.auth)) throw new Error('bad_subscription');
  if (!input.owners.length) throw new Error('no_owner');
  const old = state.pushSubs.find((x) => x.id === id);
  const sub: PushSub = {
    id,
    kind: input.kind,
    owners: [...new Set([...(old?.owners ?? []), ...input.owners])].slice(0, 6),
    keys: input.kind === 'web' ? { p256dh: String(input.keys!.p256dh).slice(0, 200), auth: String(input.keys!.auth).slice(0, 100) } : undefined,
    prefs: input.prefs === undefined && old ? old.prefs : cleanPrefs(input.prefs),
    lang: (input.lang ?? old?.lang ?? 'de').slice(0, 5),
    createdAt: old?.createdAt ?? Date.now(),
  };
  state.pushSubs = [...state.pushSubs.filter((x) => x.id !== id), sub];
  persist();
  return sub;
}

/** Only an owner may read, change or remove a device's settings. */
export function pushSubFor(id: string, callerKeys: string[]): PushSub | null {
  const sub = state.pushSubs.find((x) => x.id === id);
  return sub && sub.owners.some((o) => callerKeys.includes(o)) ? sub : null;
}

export function setPushPrefs(id: string, callerKeys: string[], prefs: unknown): PushSub {
  const sub = pushSubFor(id, callerKeys);
  if (!sub) throw new Error('not_found');
  sub.prefs = cleanPrefs({ ...sub.prefs, ...(prefs as object) });
  persist();
  return sub;
}

export function removePushSub(id: string, callerKeys?: string[]): void {
  if (callerKeys && !pushSubFor(id, callerKeys)) return;
  state.pushSubs = state.pushSubs.filter((x) => x.id !== id);
  persist();
}

/** Devices to notify for these people, in this category. */
export function pushTargets(owners: string[], category: PushCategory): PushSub[] {
  const want = new Set(owners.filter(Boolean));
  return state.pushSubs.filter((x) => x.prefs[category] && x.owners.some((o) => want.has(o)));
}

export function hasPushFor(owners: string[]): boolean {
  return state.pushSubs.some((x) => x.owners.some((o) => owners.includes(o)));
}

/** Everyone who runs this business: the owner and the further owner keys. */
export function shopNotifyKeys(shopId: string): string[] {
  const o = state.shopOwners.get(shopId);
  return [...(o ? [o] : []), ...(state.shopMembers.get(shopId) ?? [])];
}

/** The devices behind a message thread's customer key (d:device, p:phone, n:name). */
export function customerDevicesForKey(shopId: string, customerKey: string): string[] {
  if (customerKey.startsWith('d:')) return [customerKey.slice(2)];
  const out = new Set<string>();
  for (const b of state.bookings.values()) {
    if (b.shopId === shopId && !b.deviceId.startsWith('shop:') && customerKeyOf(b) === customerKey) out.add(b.deviceId);
  }
  return [...out];
}

export function pushVapidKeys(): { publicKey: string; privateKey: string } | null {
  return state.pushVapid;
}

export function setPushVapidKeys(k: { publicKey: string; privateKey: string }): void {
  if (state.pushVapid) return; // made once; changing them would orphan every browser
  state.pushVapid = k;
  persist();
}

// ---- platform growth: the three numbers that decide whether StyleNow works ---------

export interface GrowthMetrics {
  liveBusinesses: number;
  /** StyleNow-brought bookings (not the business's own link) per business, last 30 days. */
  marketplacePerBusiness: number;
  /** How many businesses fall under / around / over the 15–20 target. */
  distribution: { under10: number; from10to20: number; over20: number };
  /** Businesses live ≥ 90 days that had at least one booking in the last 30 days. */
  retention: { eligible: number; active: number; pct: number };
  /** Last 90 days: what came in through invites. */
  viral: {
    activeUsers: number; // customers who booked + live businesses
    invitesConverted: number; // friends who booked via an invite + businesses brought by salons or customers
    perUser: number; // ≈ k-factor per quarter
    newCustomers: number;
    newCustomersInvited: number;
    newBusinesses: number;
    newBusinessesInvited: number;
  };
  avgPriceCents: number;
  months: Array<{ month: string; marketplace: number; ownLink: number; newBusinesses: number; newCustomers: number }>;
}

export function growthMetrics(now = Date.now()): GrowthMetrics {
  const DAY = 864e5;
  const shops = allShops().filter((s) => !state.pausedShops.has(s.id));
  const liveIds = new Set(shops.map((s) => s.id));
  const counted = (b: Booking) => (b.status === 'confirmed' || b.status === 'completed') && !b.deviceId.startsWith('shop:');
  const since30 = now - 30 * DAY;
  const since90 = now - 90 * DAY;

  const perShop = new Map<string, number>();
  const activeShop = new Set<string>();
  const firstBooking = new Map<string, Booking>(); // device → its first booking ever
  let priceSum = 0;
  let priceN = 0;
  const months = new Map<string, { marketplace: number; ownLink: number; newBusinesses: number; newCustomers: number }>();
  const monthKey = (t: number) => new Date(t).toISOString().slice(0, 7);
  for (let i = 5; i >= 0; i--) {
    const d = new Date(now);
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() - i);
    months.set(monthKey(d.getTime()), { marketplace: 0, ownLink: 0, newBusinesses: 0, newCustomers: 0 });
  }

  for (const b of state.bookings.values()) {
    if (!counted(b) || !liveIds.has(b.shopId)) continue;
    const prev = firstBooking.get(b.deviceId);
    if (!prev || b.startsAt < prev.startsAt) firstBooking.set(b.deviceId, b);
    if (b.startsAt > now) continue;
    if (b.startsAt >= since30) {
      activeShop.add(b.shopId);
      if (b.source !== 'salon_link') perShop.set(b.shopId, (perShop.get(b.shopId) ?? 0) + 1);
    }
    if (b.startsAt >= since90) {
      priceSum += b.quote.subtotalCents;
      priceN++;
    }
    const m = months.get(monthKey(b.startsAt));
    if (m && b.source === 'salon_link') m.ownLink++;
    else if (m) m.marketplace++;
  }

  const counts = shops.map((s) => perShop.get(s.id) ?? 0);
  const distribution = { under10: counts.filter((n) => n < 10).length, from10to20: counts.filter((n) => n >= 10 && n <= 20).length, over20: counts.filter((n) => n > 20).length };

  const liveSince = (id: string) => {
    const iso = state.shopLiveSince.get(id);
    return iso ? Date.parse(`${iso}T00:00:00Z`) : 0; // seeded demo businesses: live from the start
  };
  const eligible = shops.filter((s) => liveSince(s.id) <= now - 90 * DAY);
  const active = eligible.filter((s) => activeShop.has(s.id)).length;

  // Customers: active = booked in the last 90 days; new = first booking in the last 90 days.
  const activeCustomers = new Set<string>();
  for (const b of state.bookings.values()) if (counted(b) && b.startsAt >= since90 && b.startsAt <= now) activeCustomers.add(b.deviceId);
  let newCustomers = 0;
  let newCustomersInvited = 0;
  for (const b of firstBooking.values()) {
    if (b.startsAt < since90 || b.startsAt > now) continue;
    newCustomers++;
    if (b.referredBy) newCustomersInvited++;
    const m = months.get(monthKey(b.startsAt));
    if (m) m.newCustomers++;
  }
  const newShops = shops.filter((s) => liveSince(s.id) >= since90);
  for (const s of shops) {
    const t = liveSince(s.id);
    const m = t ? months.get(monthKey(t)) : undefined;
    if (m) m.newBusinesses++;
  }
  const invitedShopIds = new Set([
    ...state.salonReferrals.filter((r) => r.at >= since90).map((r) => r.newShopId),
    ...state.bizInviteWins.filter((w) => w.at >= since90).map((w) => w.shopId),
  ]);
  const newBusinessesInvited = newShops.filter((s) => invitedShopIds.has(s.id)).length;
  const activeUsers = activeCustomers.size + shops.length;
  const invitesConverted = newCustomersInvited + newBusinessesInvited;

  const r1 = (x: number) => Math.round(x * 10) / 10;
  return {
    liveBusinesses: shops.length,
    marketplacePerBusiness: shops.length ? r1(counts.reduce((a, b) => a + b, 0) / shops.length) : 0,
    distribution,
    retention: { eligible: eligible.length, active, pct: eligible.length ? Math.round((active / eligible.length) * 100) : 0 },
    viral: {
      activeUsers,
      invitesConverted,
      perUser: activeUsers ? Math.round((invitesConverted / activeUsers) * 100) / 100 : 0,
      newCustomers,
      newCustomersInvited,
      newBusinesses: newShops.length,
      newBusinessesInvited,
    },
    avgPriceCents: priceN ? Math.round(priceSum / priceN) : 0,
    months: [...months.entries()].map(([month, v]) => ({ month, ...v })),
  };
}

/**
 * What StyleNow could be worth in 3 years — a planning model, not a valuation.
 * Simulated month by month: the number of live businesses grows in a straight
 * line between the year-end targets, and a business starts paying commission
 * once its free months are over (it still brings Prime, no-show and voucher
 * income before that).
 */
export interface ValuationInput {
  businesses: [number, number, number]; // live at the end of year 1, 2, 3
  bookingsPerBusiness: number; // StyleNow-brought bookings per business per month
  avgPriceCents: number;
  commissionPct: number;
  extrasPct: number; // Prime share, no-show fees, unused vouchers — on top of commission
  costsPerYearCents: [number, number, number];
  multiple: number; // income multiple a buyer or investor might pay
  cardSharePct?: number; // share of bookings paid by card (the rest at the salon / by voucher)
  freeMonths?: number; // commission-free months for a new business (default: the platform's)
}

export function valuationModel(i: ValuationInput) {
  const free = Math.max(0, i.freeMonths ?? COMMISSION_FREE_MONTHS);
  const points = [0, ...i.businesses];
  /** live businesses after `m` months (0…36), straight line between year ends */
  const live = (m: number) => {
    if (m <= 0) return 0;
    const y = Math.min(2, Math.floor(m / 12));
    const t = Math.min(1, (m - y * 12) / 12);
    return points[y] + (points[y + 1] - points[y]) * t;
  };
  const perBookingBase = i.bookingsPerBusiness * i.avgPriceCents * (i.commissionPct / 100); // commission per business per month
  const payingMonth = perBookingBase * (1 + i.extrasPct / 100);
  const extrasMonth = perBookingBase * (i.extrasPct / 100);
  // StyleNow pays the card fee only on its own share: 1.5 % plus its pro-rata part of the 25 ct
  const feeRate = ((i.cardSharePct ?? 70) / 100) * (CARD_FEE_PCT / 100 + (i.avgPriceCents > 0 ? CARD_FEE_FIXED_CENTS / i.avgPriceCents : 0));
  const years = [0, 1, 2].map((y) => {
    let revenue = 0;
    let gmv = 0;
    for (let k = 0; k < 12; k++) {
      const mid = y * 12 + k + 0.5;
      const all = live(mid);
      const paying = Math.min(all, live(mid - free)); // a shrinking plan cannot have more paying than live
      revenue += paying * payingMonth + (all - paying) * extrasMonth;
      gmv += all * i.bookingsPerBusiness * i.avgPriceCents; // everything customers pay through StyleNow — most goes to the businesses
    }
    const income = Math.round(revenue);
    const gross = Math.round(income * (1 - feeRate));
    const costs = i.costsPerYearCents[y];
    return {
      year: y + 1,
      businessesEnd: i.businesses[y],
      paying: Math.round(Math.min(i.businesses[y], live((y + 1) * 12 - free))), // paying commission at the end of the year
      gmvCents: Math.round(gmv),
      revenueCents: income,
      grossProfitCents: gross,
      costsCents: costs,
      profitCents: gross - costs,
    };
  });
  // run-rate at the end of year 3: twelve times the last month's speed
  const payingEnd = Math.min(i.businesses[2], live(36 - free));
  const runRateCents = Math.round(12 * (payingEnd * payingMonth + (i.businesses[2] - payingEnd) * extrasMonth));
  return { years, runRateCents, valueCents: Math.round(runRateCents * i.multiple), perBusinessYearCents: Math.round(12 * payingMonth), freeMonths: free };
}

// ---- getting started: a business's setup progress, derived from what it has really done ----

export type SetupStepId = 'logo' | 'photos' | 'payout' | 'link' | 'customers' | 'notify' | 'first_visit' | 'invite';
export interface SetupProgress {
  steps: Array<{ id: SetupStepId; done: boolean }>;
  done: number;
  total: number;
}

export function setupProgress(shopId: string): SetupProgress {
  if (!shopById(shopId)) return { steps: [], done: 0, total: 0 };
  let viaOwnLink = false;
  let completed = false;
  const people = new Set<string>();
  for (const b of state.bookings.values()) {
    if (b.shopId !== shopId || !wasReallyBooked(b)) continue;
    if (b.source === 'salon_link' && !b.deviceId.startsWith('shop:')) viaOwnLink = true;
    if (b.status === 'completed') completed = true;
    people.add(customerKeyOf(b));
  }
  const steps: SetupProgress['steps'] = [
    { id: 'logo', done: state.shopLogos.has(shopId) },
    { id: 'photos', done: (state.shopPhotos.get(shopId)?.length ?? 0) > 0 },
    { id: 'payout', done: state.payoutAccounts.get(shopId)?.payoutsEnabled === true },
    { id: 'link', done: viaOwnLink },
    { id: 'customers', done: importedCustomerCount(shopId) > 0 || people.size >= 10 },
    { id: 'notify', done: hasPushFor(shopNotifyKeys(shopId)) },
    { id: 'first_visit', done: completed },
    { id: 'invite', done: state.salonReferrals.some((r) => r.referrerShopId === shopId) },
  ];
  return { steps, done: steps.filter((x) => x.done).length, total: steps.length };
}

// ---- card on file: a pay-at-salon visit guaranteed against no-shows ---------------------

export interface CardOnFile {
  /** masked, e.g. "Visa ····4242" */
  label: string;
  /** the exact wording the guest agreed to, and when */
  consentText: string;
  at: number;
  /** processor references; absent for the demo checkout */
  customerId?: string;
  paymentMethodId?: string;
}

export interface FeeCharge {
  status: 'pending' | 'paid' | 'failed' | 'waived' | 'refunded';
  cents: number;
  at: number;
  paymentIntentId?: string;
  error?: string;
  attempts: number;
}

/** Card processors refuse smaller amounts. */
export const MIN_CARD_FEE_CENTS = 50;

/** Off until the business switches it on. */
export function cardHoldOf(shopId: string): boolean {
  return state.cardHold.get(shopId) ?? false;
}

export function setCardHold(shopId: string, on: boolean): void {
  if (!shopById(shopId)) throw new Error('shop_not_found');
  state.cardHold.set(shopId, Boolean(on));
  persist();
}

/** The most a guest can be charged for not turning up / for cancelling too late. */
export interface GuaranteeFees {
  noShowCents: number;
  lateCents: number;
  freeUntilHours: number;
}

export function guaranteeFees(b: Pick<Booking, 'quote' | 'policySnapshot'>): GuaranteeFees {
  const part = (pct: number) => Math.min(b.quote.totalCents, Math.round((b.quote.totalCents * pct) / 100));
  return { noShowCents: part(b.policySnapshot.noShowFeePercent), lateCents: part(b.policySnapshot.lateFeePercent), freeUntilHours: b.policySnapshot.freeUntilHours };
}

/** Must this booking leave a card before "pay at the salon" is accepted? */
export function cardHoldRequired(b: Booking): boolean {
  if (!cardHoldOf(b.shopId) || isShopEntry(b) || b.quote.depositCents > 0) return false;
  const f = guaranteeFees(b);
  return Math.max(f.noShowCents, f.lateCents) >= MIN_CARD_FEE_CENTS;
}

/** Several seats booked together are one guarantee: one card, one text, the fees added up. */
export function sumGuarantee(list: Array<GuaranteeFees | null>): (GuaranteeFees & { seats: number }) | null {
  const all = list.filter((g): g is GuaranteeFees => g !== null);
  if (!all.length) return null;
  return {
    noShowCents: all.reduce((n, g) => n + g.noShowCents, 0),
    lateCents: all.reduce((n, g) => n + g.lateCents, 0),
    freeUntilHours: Math.max(...all.map((g) => g.freeUntilHours)),
    seats: all.length,
  };
}

/** The guarantee for a booking together with everyone booked in the same party. */
export function guaranteeOf(bookingId: string): (GuaranteeFees & { seats: number; bookingFeeCents: number }) | null {
  const b = state.bookings.get(bookingId);
  if (!b) return null;
  const party = b.duoId ? [...state.bookings.values()].filter((x) => x.duoId === b.duoId && !x.status.startsWith('cancelled')) : [b];
  const sum = sumGuarantee(party.map((x) => (cardHoldRequired(x) ? guaranteeFees(x) : null)));
  return sum && { ...sum, bookingFeeCents: party.reduce((n, x) => n + (x.bookingFee?.cents ?? 0), 0) };
}

/** The wording the guest agrees to — shown at checkout and stored with the booking, word for word. */
export function guaranteeText(lang: 'de' | 'en', shopName: string, f: GuaranteeFees & { seats?: number; bookingFeeCents?: number }): string {
  const many = (f.seats ?? 1) > 1;
  const eur = (c: number) => new Intl.NumberFormat(lang === 'de' ? 'de-DE' : 'en-GB', { style: 'currency', currency: 'EUR' }).format(c / 100);
  const fee = f.bookingFeeCents ?? 0;
  if (lang === 'de') {
    return `Ich bin einverstanden, dass StyleNow diese Karte für meinen Termin bei ${shopName} belastet: mit ${many ? 'bis zu ' : ''}${eur(f.noShowCents)}, wenn ${many ? 'jemand von uns' : 'ich'} nicht ${many ? 'erscheint' : 'erscheine'}${f.lateCents > 0 ? `, und mit ${many ? 'bis zu ' : ''}${eur(f.lateCents)}, wenn ich weniger als ${f.freeUntilHours} Stunden vorher absage` : ''}. ${fee > 0 ? `Jetzt wird nur die Buchungsgebühr von ${eur(fee)} abgebucht.` : 'Jetzt wird nichts abgebucht.'} Das gilt auch für Folgetermine, die ich aus diesem Termin buche (zum jeweiligen Preis). Die Karte wird nach dem Termin gelöscht.`;
  }
  return `I agree that StyleNow may charge this card for my appointment at ${shopName}: ${many ? 'up to ' : ''}${eur(f.noShowCents)} if ${many ? 'one of us does' : 'I do'} not turn up${f.lateCents > 0 ? `, and ${many ? 'up to ' : ''}${eur(f.lateCents)} if I cancel less than ${f.freeUntilHours} hours before` : ''}. ${fee > 0 ? `Only the booking fee of ${eur(fee)} is charged now.` : 'Nothing is charged now.'} This also covers repeat appointments I book from this one (at their price). The card is deleted after the visit.`;
}

export function recordCardOnFile(bookingId: string, card: Omit<CardOnFile, 'at'>): Booking {
  const b = state.bookings.get(bookingId);
  if (!b) throw new Error('not_found');
  if (!card.consentText.trim()) throw new Error('consent_required');
  if (!['hold', 'pending_payment', 'confirmed'].includes(b.status)) throw new HoldExpired();
  b.cardOnFile = { ...card, label: card.label.slice(0, 40), consentText: card.consentText.slice(0, 1000), at: Date.now() };
  persist();
  return b;
}

/** What the agreed fee still has to take from the card, after what was already paid and kept. */
export function feeDueOnCard(b: Booking): number {
  if (!b.cardOnFile || !b.cancellation || b.status === 'cancelled_by_shop') return 0;
  const due = b.cancellation.feeCents - b.paidCents;
  return due >= MIN_CARD_FEE_CENTS ? due : 0;
}

/**
 * Reserve the charge before talking to the processor: whoever calls second
 * (a double click, a retry racing the first) gets null and charges nothing.
 */
export function beginFeeCharge(bookingId: string): { cents: number; attempt: number; card: CardOnFile } | null {
  const b = state.bookings.get(bookingId);
  if (!b || (b.feeCharge && b.feeCharge.status !== 'failed')) return null;
  const cents = feeDueOnCard(b);
  if (cents <= 0) return null;
  const attempts = (b.feeCharge?.attempts ?? 0) + 1;
  b.feeCharge = { status: 'pending', cents, at: Date.now(), attempts };
  persist();
  return { cents, attempt: attempts, card: b.cardOnFile! };
}

/** Charges that were started but never got an answer (a crash, a dead connection). */
export function feeChargesPending(olderThanMs: number, now = Date.now()): Array<{ bookingId: string; cents: number; attempt: number; card: CardOnFile }> {
  return [...state.bookings.values()]
    .filter((b) => b.feeCharge?.status === 'pending' && b.cardOnFile && b.feeCharge.at <= now - olderThanMs)
    .map((b) => ({ bookingId: b.id, cents: b.feeCharge!.cents, attempt: b.feeCharge!.attempts, card: b.cardOnFile! }));
}

export function finishFeeCharge(bookingId: string, result: { ok: true; paymentIntentId?: string } | { ok: false; error: string }): void {
  const b = state.bookings.get(bookingId);
  if (!b?.feeCharge || b.feeCharge.status !== 'pending') return;
  b.feeCharge = result.ok
    ? { ...b.feeCharge, status: 'paid', at: Date.now(), paymentIntentId: result.paymentIntentId, error: undefined }
    : { ...b.feeCharge, status: 'failed', at: Date.now(), error: result.error.slice(0, 120) };
  persist();
}

/** The business lets it go: an unpaid fee is dropped; a paid one must be refunded (returns what to send back). */
export function waiveFee(shopId: string, bookingId: string): { refundCents: number; paymentIntentId?: string } {
  const b = state.bookings.get(bookingId);
  if (!b || b.shopId !== shopId) throw new Error('not_found');
  const f = b.feeCharge;
  if (f?.status === 'pending') throw new Error('in_progress');
  if (f?.status === 'waived' || f?.status === 'refunded') return { refundCents: 0 };
  if (f?.status === 'paid') {
    // The salon's half is on its way right now: first let that finish.
    if (b.payout?.status === 'pending') throw new Error('in_progress');
    b.feeCharge = { ...f, status: 'refunded', at: Date.now() };
    persist();
    return { refundCents: f.cents, paymentIntentId: f.paymentIntentId };
  }
  const cents = feeDueOnCard(b);
  if (!f && cents <= 0) throw new Error('nothing_due');
  b.feeCharge = { status: 'waived', cents: f?.cents ?? cents, at: Date.now(), attempts: f?.attempts ?? 0 };
  persist();
  return { refundCents: 0 };
}

/** A refund the processor refused is not a refund: put the fee back to "paid". */
export function undoFeeRefund(bookingId: string): void {
  const b = state.bookings.get(bookingId);
  if (b?.feeCharge?.status === 'refunded') b.feeCharge = { ...b.feeCharge, status: 'paid' };
  persist();
}

/** The visit is over (or the fee settled): there is no reason left to keep the card. */
export function cardNoLongerNeeded(b: Booking): boolean {
  if (!b.cardOnFile) return false;
  if (b.status === 'completed' || b.status === 'cancelled_by_shop') return true;
  if (b.status === 'hold' || b.status === 'pending_payment') return (b.holdExpiresAt ?? 0) < Date.now();
  if (b.status === 'confirmed') return false;
  return feeDueOnCard(b) === 0 || ['paid', 'waived', 'refunded'].includes(b.feeCharge?.status ?? '');
}

export function bookingsWithStaleCards(): Booking[] {
  return [...state.bookings.values()].filter(cardNoLongerNeeded);
}

/** Drop the card; returns the processor's reference when no other booking still relies on it. */
export function forgetCard(bookingId: string): string | null {
  const b = state.bookings.get(bookingId);
  if (!b || !cardNoLongerNeeded(b)) return null;
  const pm = b.cardOnFile!.paymentMethodId;
  delete b.cardOnFile;
  persist();
  if (!pm) return null;
  for (const x of state.bookings.values()) if (x.cardOnFile?.paymentMethodId === pm) return null;
  return pm;
}

// ---- follow-up emails: review request and "we miss you" --------------------------------
//
// Both are advertising in the eyes of German law, so they only ever go to
// guests who agreed (the tick box at checkout, or the marketing consent in
// their account), and every one of them carries a way out that is honoured.

export interface AutoMessages {
  review: boolean;
  winback: boolean;
  /** weeks without a visit before "we miss you" goes out */
  winbackWeeks: number;
}

function cleanAutoMessages(m: Partial<AutoMessages>): AutoMessages {
  const w = Math.round(Number(m.winbackWeeks));
  return { review: m.review !== false, winback: m.winback === true, winbackWeeks: Number.isFinite(w) ? Math.min(52, Math.max(4, w)) : 8 };
}

export function autoMessagesOf(shopId: string): AutoMessages {
  return state.autoMessages.get(shopId) ?? { review: true, winback: false, winbackWeeks: 8 };
}

export function setAutoMessages(shopId: string, patch: Partial<AutoMessages>): AutoMessages {
  if (!shopById(shopId)) throw new Error('shop_not_found');
  const next = cleanAutoMessages({ ...autoMessagesOf(shopId), ...patch });
  state.autoMessages.set(shopId, next);
  persist();
  return next;
}

export function optOutOfMail(shopId: string, email: string): void {
  state.mailOptOut.add(`${shopId}:${email.trim().toLowerCase()}`);
  persist();
}

function mayFollowUp(b: Booking): boolean {
  const email = (b.guestEmail ?? '').toLowerCase();
  if (!email || state.mailOptOut.has(`${b.shopId}:${email}`)) return false;
  const consents = state.accounts.get(email)?.profile.consents as { marketing?: boolean } | undefined;
  return b.marketingOk === true || consents?.marketing === true;
}

const DAY_MS = 864e5;

/** Completed 2 hours to 7 days ago, not reviewed, not asked — and nobody is asked twice within 90 days. */
export function reviewRequestsDue(now = Date.now(), minAgeMs = 2 * 36e5): Booking[] {
  const asked = new Map<string, number>();
  const due = new Map<string, Booking>();
  const key = (b: Booking) => `${b.shopId}:${(b.guestEmail ?? '').toLowerCase()}`;
  for (const b of state.bookings.values()) if (b.reviewAskedAt) asked.set(key(b), Math.max(asked.get(key(b)) ?? 0, b.reviewAskedAt));
  for (const b of state.bookings.values()) {
    const done = b.completedAt ?? 0;
    if (b.status !== 'completed' || b.review || b.reviewAskedAt || !done || done > now - minAgeMs || done < now - 7 * DAY_MS) continue;
    if (!autoMessagesOf(b.shopId).review || !mayFollowUp(b) || (asked.get(key(b)) ?? 0) > now - 90 * DAY_MS) continue;
    const other = due.get(key(b));
    if (!other || (other.completedAt ?? 0) < done) due.set(key(b), b);
  }
  return [...due.values()];
}

/** Last visit longer ago than the business's own limit, nothing booked, and not written to about it yet. */
export function winbacksDue(now = Date.now()): Booking[] {
  const last = new Map<string, Booking>();
  const upcoming = new Set<string>();
  const key = (b: Booking) => `${b.shopId}:${(b.guestEmail ?? '').toLowerCase()}`;
  for (const b of state.bookings.values()) {
    if (!b.guestEmail || !state.autoMessages.get(b.shopId)?.winback) continue;
    if (b.status === 'confirmed' || (b.status === 'pending_payment' && (b.holdExpiresAt ?? 0) > now)) upcoming.add(key(b));
    if (b.status !== 'completed') continue;
    const prev = last.get(key(b));
    if (!prev || (prev.completedAt ?? prev.startsAt) < (b.completedAt ?? b.startsAt)) last.set(key(b), b);
  }
  return [...last.entries()]
    .filter(([k, b]) => {
      const age = now - (b.completedAt ?? b.startsAt);
      // a year is long enough: whoever has not come back by then has moved on
      return !upcoming.has(k) && !b.winbackAt && age >= autoMessagesOf(b.shopId).winbackWeeks * 7 * DAY_MS && age <= 365 * DAY_MS && mayFollowUp(b);
    })
    .map(([, b]) => b);
}

export function markFollowUpSent(bookingId: string, kind: 'review' | 'winback', now = Date.now()): void {
  const b = state.bookings.get(bookingId);
  if (!b) return;
  if (kind === 'review') b.reviewAskedAt = now;
  else b.winbackAt = now;
  persist();
}

// ---- calendar subscription (iCal) ------------------------------------------------------

export interface CalendarFeed {
  shopId: string;
  /** one team member's appointments, or null for the whole business */
  staffId: string | null;
  createdAt: number;
}

export function calendarFeedOf(shopId: string, staffId: string | null): string | null {
  for (const [token, f] of state.calendarFeeds) if (f.shopId === shopId && f.staffId === staffId) return token;
  return null;
}

/** A fresh secret address; the previous one stops working at once. */
export function setCalendarFeed(shopId: string, staffId: string | null, token: string): void {
  if (!shopById(shopId)) throw new Error('shop_not_found');
  if (staffId && !effectiveStaff(shopId).some((x) => x.id === staffId)) throw new Error('staff_not_found');
  if (token.length < 32) throw new Error('weak_token');
  removeCalendarFeed(shopId, staffId);
  state.calendarFeeds.set(token, { shopId, staffId, createdAt: Date.now() });
  persist();
}

export function removeCalendarFeed(shopId: string, staffId: string | null): void {
  for (const [token, f] of state.calendarFeeds) if (f.shopId === shopId && f.staffId === staffId) state.calendarFeeds.delete(token);
  persist();
}

export interface CalendarFeedEvent {
  id: string;
  startsAt: number;
  endsAt: number;
  guestName: string;
  services: string;
  staffName: string;
  reference: string;
}

/** Appointments from 30 days back to a year ahead; null when the address is unknown or was reset. */
export function calendarFeedEvents(token: string, now = Date.now()): { name: string; staffId: string | null; events: CalendarFeedEvent[] } | null {
  const feed = state.calendarFeeds.get(token);
  const shop = feed ? shopById(feed.shopId) : undefined;
  if (!feed || !shop) return null;
  const staff = new Map(effectiveStaff(shop.id).map((x) => [x.id, x.name]));
  if (feed.staffId && !staff.has(feed.staffId)) return null; // left the team: the address dies with the seat
  const events = [...state.bookings.values()]
    .filter((b) => b.shopId === feed.shopId && (!feed.staffId || b.staffId === feed.staffId) && (b.status === 'confirmed' || b.status === 'completed') && b.startsAt > now - 30 * DAY_MS && b.startsAt < now + 365 * DAY_MS)
    .sort((a, b) => a.startsAt - b.startsAt)
    .map((b) => ({
      id: b.id,
      startsAt: b.startsAt,
      endsAt: b.endsAt,
      guestName: b.guestName,
      services: b.serviceIds.map((id) => serviceOf(shop, id)?.name.de ?? id).join(' + '),
      staffName: staff.get(b.staffId) ?? '',
      reference: b.reference,
    }));
  return { name: feed.staffId ? `${shop.name} – ${staff.get(feed.staffId)}` : shop.name, staffId: feed.staffId, events };
}
