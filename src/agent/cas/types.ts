/**
 * Shapes returned by the casParser Lambda (python/cas_parser/handler.py).
 * Numbers arrive as decimal strings so no precision is lost on the way.
 */

export type ParsedEquity = {
  isin: string;
  name: string | null;
  symbol: string | null;
  exchange: string | null;
  units: string | null;
  price: string | null;
  value: string | null;
};

export type ParsedDematMf = {
  isin: string;
  name: string | null;
  amfi: string | null;
  folio: string | null;
  units: string | null;
  nav: string | null;
  value: string | null;
  cost: string | null;
};

export type ParsedBond = {
  isin: string;
  name: string | null;
  units: string | null;
  price: string | null;
  value: string | null;
};

export type ParsedAccount = {
  kind: 'demat' | 'mf_folios';
  depository: string | null;
  dpId: string | null;
  clientId: string | null;
  brokerName: string | null;
  jointHolders: number;
  /** The account's value as printed on the statement's summary; the rows must add up to it. */
  reportedValue?: string | null;
  equities: ParsedEquity[];
  mutualFunds: ParsedDematMf[];
  bonds: ParsedBond[];
};

export type ParsedTransaction = {
  date: string | null;
  type: string;
  description: string;
  amount: string | null;
  units: string | null;
  nav: string | null;
  balance: string | null;
};

export type ParsedFolioScheme = {
  folio: string;
  amc: string | null;
  isin: string | null;
  amfi: string | null;
  name: string | null;
  type: string | null;
  rta: string | null;
  units: string | null;
  nav: string | null;
  value: string | null;
  cost: string | null;
  valuationDate: string | null;
  transactions: ParsedTransaction[];
};

export type ParsedCas = {
  ok: true;
  passwordIndex: number;
  issuer: 'CDSL' | 'NSDL' | 'CAMS' | 'KFINTECH' | string;
  casType: string | null;
  periodFrom: string | null;
  periodTo: string | null;
  warnings: number;
  accounts: ParsedAccount[];
  folios: ParsedFolioScheme[];
  skippedOtherInvestor: number;
};

export type ParserFailure = {
  ok: false;
  error: 'wrong_password' | 'not_cas' | 'parse_failed' | 'bad_input' | 'unavailable';
};

export type ParserResult = ParsedCas | ParserFailure;

/** Which kind of sender a statement came from decides the password order. */
export type CasSource = 'depository' | 'rta' | 'upload';
