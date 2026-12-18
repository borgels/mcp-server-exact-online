import { z } from 'zod/v4';

/**
 * Short Danish titles for the input fields of the change tools (JSON Schema `title`). A host that shows a change to
 * a person before it is sent, such as a card with the fields and their values, shows these instead of the field
 * names. A field whose meaning differs from the one here gets its own title where it is defined (`.meta({ title })`,
 * after `.optional()`); every other field takes its title from this list. A field of a change tool without a title
 * stops the server at start (titled below), and test/tools.test.ts checks every field at every depth.
 */
export const FIELD_TITLES: Readonly<Record<string, string>> = {
  accountId: 'Relation',
  action: 'Opret også',
  activityId: 'Aktivitet',
  add: 'Nye linjer',
  addressLine1: 'Adresse',
  addressLine2: 'Adresse, linje 2',
  amount: 'Beløb',
  barcode: 'Stregkode',
  blockEntry: 'Spær registrering',
  blockInvoicing: 'Spær fakturering',
  blocked: 'Spærret',
  body: 'Tekst',
  budgetedAmount: 'Budget',
  budgetedCosts: 'Budgetterede omkostninger',
  budgetedRevenue: 'Budgetteret omsætning',
  businessEmail: 'Arbejdsmail',
  businessPhone: 'Arbejdstelefon',
  chamberOfCommerce: 'Handelsregisternummer',
  city: 'By',
  classificationId: 'Projektklassifikation',
  closingBalance: 'Slutsaldo',
  closingDate: 'Forventet afgørelse',
  code: 'Nummer',
  contactId: 'Kontaktperson',
  contentBase64: 'Fil',
  contentType: 'Filtype',
  costCenter: 'Omkostningssted',
  costPriceNew: 'Ny kostpris',
  costUnit: 'Omkostningsbærer',
  country: 'Land',
  creditNote: 'Kreditnota',
  currency: 'Valuta',
  customerId: 'Kunde',
  customerPOnumber: 'Kundens ordrenummer',
  date: 'Dato',
  deliveryDate: 'Leveringsdato',
  description: 'Beskrivelse',
  discount: 'Rabat',
  documentDate: 'Dokumentdato',
  documentId: 'Dokument',
  dueDate: 'Forfaldsdato',
  email: 'E-mail',
  employeeId: 'Medarbejder',
  endDate: 'Slutdato',
  entryDate: 'Fakturadato',
  extraDescription: 'Ekstra beskrivelse',
  fileName: 'Filnavn',
  financialPeriod: 'Periode',
  financialYear: 'Regnskabsår',
  firstName: 'Fornavn',
  glAccountId: 'Konto',
  glCostsId: 'Omkostningskonto',
  glRevenueId: 'Indtægtskonto',
  initials: 'Initialer',
  invoiceDate: 'Fakturadato',
  invoiceId: 'Salgsfaktura',
  invoiceJournal: 'Salgsjournal',
  invoiceToId: 'Faktureres til',
  isPurchaseItem: 'Kan købes',
  isSales: 'Kan faktureres',
  isSalesItem: 'Kan sælges',
  isStockItem: 'Lagervare',
  isSupplier: 'Leverandør',
  itemGroupId: 'Varegruppe',
  itemId: 'Vare',
  jobTitle: 'Stilling',
  journal: 'Journal',
  journalCode: 'Journal',
  kind: 'Slags',
  language: 'Sprog',
  lastName: 'Efternavn',
  lineId: 'Linje',
  lines: 'Linjer',
  managerId: 'Projektleder',
  mobile: 'Mobil',
  mutationId: 'Registrering',
  name: 'Navn',
  netPrice: 'Nettopris',
  notes: 'Noter',
  openItemId: 'Åben post',
  openingBalance: 'Startsaldo',
  optional: 'Valgfri linje',
  orderAccountId: 'Kunde',
  orderDate: 'Ordredato',
  orderId: 'Salgsordre',
  orderedById: 'Kunde',
  ourRef: 'Vores fakturanummer',
  paymentCondition: 'Betalingsbetingelse',
  paymentConditionPurchase: 'Betalingsbetingelse, køb',
  paymentConditionSales: 'Betalingsbetingelse, salg',
  paymentReference: 'Betalingsreference',
  payrollPeriod: 'Lønperiode',
  payrollYear: 'Lønår',
  phone: 'Telefon',
  postcode: 'Postnummer',
  price: 'Pris',
  priceId: 'Salgspris',
  projectId: 'Projekt',
  purchaseCurrency: 'Valuta, køb',
  purchaseOrderId: 'Indkøbsordre',
  purchaseVatCode: 'Momskode, køb',
  quantity: 'Antal',
  quotationDate: 'Tilbudsdato',
  quotationId: 'Tilbud',
  reasonCodeId: 'Årsag',
  receiptDate: 'Forventet modtagelse',
  remarks: 'Bemærkning',
  remove: 'Linjer, der fjernes',
  reportingPeriod: 'Periode',
  reportingYear: 'Regnskabsår',
  salesCurrency: 'Valuta, salg',
  salesTimeQuantity: 'Solgte timer',
  salesVatCode: 'Momskode, salg',
  sendEmail: 'Send på mail',
  startDate: 'Startdato',
  status: 'Status',
  subject: 'Emne',
  supplierId: 'Leverandør',
  timeTransactionId: 'Tidsregistrering',
  title: 'Tiltale',
  type: 'Type',
  unit: 'Enhed',
  unitPrice: 'Stykpris',
  update: 'Linjer, der ændres',
  value: 'Antal',
  vatAmount: 'Momsbeløb',
  vatCode: 'Momskode',
  vatNumber: 'Momsnummer',
  warehouseId: 'Lager',
  website: 'Hjemmeside',
  yourRef: 'Reference',
};

/** The title a schema already has, also under `.optional()`. */
function ownTitle(schema: z.ZodType): string | undefined {
  const title = z.globalRegistry.get(schema)?.title;
  if (title !== undefined) return title;
  return schema instanceof z.ZodOptional ? ownTitle(schema.unwrap() as z.ZodType) : undefined;
}

/**
 * The shape with a title on every field: the one it already has, else `titles[key]`, else FIELD_TITLES[key]. A field
 * without any is a mistake in this server and throws when the module loads.
 */
export function titled<S extends z.ZodRawShape>(shape: S, titles: Readonly<Record<string, string>> = {}): S {
  const out: Record<string, z.ZodType> = {};
  for (const [key, schema] of Object.entries(shape) as Array<[string, z.ZodType]>) {
    if (ownTitle(schema) !== undefined) {
      out[key] = schema;
      continue;
    }
    const title = titles[key] ?? FIELD_TITLES[key];
    if (title === undefined) throw new Error(`The field ${key} of a change tool has no title.`);
    out[key] = schema.meta({ title });
  }
  return out as unknown as S;
}

/**
 * ISO 3166-1 alpha-2: the officially assigned country codes. Exact's Country field takes these.
 * Written as one text with spaces, so no piece of it looks like a key (src/key-admission.ts).
 */
export const ISO_COUNTRY_CODES: ReadonlySet<string> = new Set(
  (
    'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ ' +
    'CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR ' +
    'GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP ' +
    'KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS ' +
    'MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS ' +
    'RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW ' +
    'TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW'
  ).split(' '),
);
