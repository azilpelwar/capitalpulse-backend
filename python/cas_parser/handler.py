"""
CAS (Consolidated Account Statement) parser Lambda. docs/INDIA_CAS.md.

Input (invoked by the TypeScript backend, never over HTTP):
    {"pdf": "<base64>", "passwords": ["...", ...], "pan": "ABCDE1234F"}

Tries each password in order and parses the statement with casparser
(deterministic code, no model). Only data that belongs to `pan` is
returned: depository accounts whose first holder is that PAN, and
CAMS / KFintech folios printed with that PAN. Everything else is dropped
and only counted.

Output:
    {"ok": true, "passwordIndex": 0, "issuer": "CDSL", "casType": null,
     "periodFrom": "2026-09-01", "periodTo": "2026-09-30",
     "accounts": [...], "folios": [...], "skippedOtherInvestor": 1,
     "warnings": 0}
    {"ok": false, "error": "wrong_password" | "not_cas" | "parse_failed" | "bad_input"}

A second action unlocks a password-protected PDF for the statement import:
    {"action": "unlock", "pdf": "<base64>", "password": "..."}   ("" for a PDF locked against editing only)
    -> {"ok": true, "pdf": "<base64, no password>"}
    -> {"ok": false, "error": "wrong_password" | "parse_failed" | "bad_input"}

Never logs the PDF, the passwords, the PAN or any holding.
"""

import base64
import logging
import re
from datetime import date, datetime
from decimal import Decimal
from typing import Any, Dict, List, Optional

logger = logging.getLogger()
logger.setLevel(logging.INFO)

PAN_RE = re.compile(r"^[A-Z]{5}[0-9]{4}[A-Z]$")
MAX_PDF_BYTES = 6_000_000
MAX_TRANSACTIONS_PER_SCHEME = 5000


def _num(value: Optional[Decimal]) -> Optional[str]:
    if value is None:
        return None
    return format(Decimal(value), "f")


def _iso(value: Any) -> Optional[str]:
    """Statement dates come as date objects or strings like 01-Sep-2026."""
    if value is None or value == "":
        return None
    if isinstance(value, datetime):
        return value.date().isoformat()
    if isinstance(value, date):
        return value.isoformat()
    text = str(value).strip()
    for fmt in ("%d-%b-%Y", "%d-%B-%Y", "%d/%m/%Y", "%Y-%m-%d", "%d-%m-%Y", "%d %b %Y", "%d %B %Y"):
        try:
            return datetime.strptime(text, fmt).date().isoformat()
        except ValueError:
            continue
    try:
        from dateutil import parser as dateparser

        return dateparser.parse(text, dayfirst=True).date().isoformat()
    except Exception:  # noqa: BLE001 - unknown format: no date
        return None


def _clean_pan(value: Any) -> Optional[str]:
    if not isinstance(value, str):
        return None
    pan = value.strip().upper()
    return pan if PAN_RE.match(pan) else None


def _enum(value: Any) -> str:
    return str(getattr(value, "value", value) or "UNKNOWN")


def normalize_depository(data: Any, pan: str) -> Dict[str, Any]:
    accounts: List[Dict[str, Any]] = []
    skipped = 0
    for account in data.accounts:
        owners = list(account.owners or [])
        first = _clean_pan(owners[0].PAN) if owners else None
        if first != pan:
            skipped += 1
            continue
        is_folios = (account.type or "").lower().startswith("mutual fund folios")
        accounts.append(
            {
                "kind": "mf_folios" if is_folios else "demat",
                "depository": None if is_folios else (account.type or "").upper()[:20] or None,
                "dpId": (account.dp_id or "").strip() or None,
                "clientId": (account.client_id or "").strip() or None,
                "brokerName": (account.name or "").strip()[:200] or None,
                "jointHolders": max(0, len(owners) - 1),
                # Printed on the statement's summary page, to check the rows against.
                "reportedValue": _num(account.balance),
                "equities": [
                    {
                        "isin": e.isin,
                        "name": (e.name or "")[:255] or None,
                        "symbol": e.symbol,
                        "exchange": e.exchange,
                        "units": _num(e.num_shares),
                        "price": _num(e.price),
                        "value": _num(e.value),
                    }
                    for e in account.equities
                ],
                "mutualFunds": [
                    {
                        "isin": m.isin,
                        "name": (m.name or "")[:300] or None,
                        "amfi": m.amfi,
                        "folio": (m.folio or "").strip() or None,
                        "units": _num(m.balance),
                        "nav": _num(m.nav),
                        "value": _num(m.value),
                        "cost": _num(m.total_cost),
                    }
                    for m in account.mutual_funds
                ],
                "bonds": [
                    {
                        "isin": b.isin,
                        "name": (b.name or "")[:255] or None,
                        "units": _num(b.num_bonds),
                        "price": _num(b.market_price),
                        "value": _num(b.value),
                    }
                    for b in (account.bonds or [])
                ],
            }
        )
    return {"accounts": accounts, "folios": [], "skippedOtherInvestor": skipped}


def normalize_rta(data: Any, pan: str) -> Dict[str, Any]:
    folio_pans = {_clean_pan(f.PAN) for f in data.folios if _clean_pan(f.PAN)}
    single_investor = folio_pans <= {pan}
    folios: List[Dict[str, Any]] = []
    skipped = 0
    for folio in data.folios:
        folio_pan = _clean_pan(folio.PAN)
        # A folio printed without a PAN is kept only when every folio in the
        # statement that does show one shows this user's PAN.
        if folio_pan != pan and not (folio_pan is None and single_investor):
            skipped += 1
            continue
        for scheme in folio.schemes:
            valuation = scheme.valuation
            folios.append(
                {
                    "folio": (folio.folio or "").strip()[:40],
                    "amc": (folio.amc or "").strip()[:200] or None,
                    "isin": scheme.isin,
                    "amfi": scheme.amfi,
                    "name": (scheme.scheme or "")[:300] or None,
                    "type": scheme.type,
                    "rta": (scheme.rta or "")[:20] or None,
                    "units": _num(scheme.close),
                    "nav": _num(valuation.nav),
                    "value": _num(valuation.value),
                    "cost": _num(valuation.cost),
                    "valuationDate": _iso(valuation.date),
                    "transactions": [
                        {
                            "date": _iso(t.date),
                            "type": _enum(t.type)[:24],
                            "description": (t.description or "")[:300],
                            "amount": _num(t.amount),
                            "units": _num(t.units),
                            "nav": _num(t.nav),
                            "balance": _num(t.balance),
                        }
                        for t in scheme.transactions[:MAX_TRANSACTIONS_PER_SCHEME]
                    ],
                }
            )
    return {"accounts": [], "folios": folios, "skippedOtherInvestor": skipped}


def parse(pdf: bytes, passwords: List[str], pan: str, reader=None) -> Dict[str, Any]:
    if reader is None:
        from casparser import read_cas_pdf as reader  # noqa: N813 - imported lazily for tests
    from casparser.exceptions import CASParseError, IncorrectPasswordError, ParserException

    for index, password in enumerate(passwords):
        try:
            data = reader(pdf, password)
        except IncorrectPasswordError:
            continue
        except CASParseError as error:
            if "identify the CAS issuer" in str(error):
                return {"ok": False, "error": "not_cas"}
            logger.info("cas parse failed: %s", type(error).__name__)
            return {"ok": False, "error": "parse_failed"}
        except ParserException as error:
            logger.info("cas parse failed: %s", type(error).__name__)
            return {"ok": False, "error": "parse_failed"}

        issuer = _enum(data.file_type)
        if issuer in ("CDSL", "NSDL"):
            body = normalize_depository(data, pan)
            cas_type = None
        else:
            body = normalize_rta(data, pan)
            cas_type = _enum(getattr(data, "cas_type", None))
        period = data.statement_period
        return {
            "ok": True,
            "passwordIndex": index,
            "issuer": issuer,
            "casType": cas_type,
            "periodFrom": _iso(period.from_),
            "periodTo": _iso(period.to),
            "warnings": len(getattr(data, "parse_warnings", []) or []),
            **body,
        }
    return {"ok": False, "error": "wrong_password"}


# A base64 answer must fit Lambda's 6 MB response.
MAX_UNLOCK_BYTES = 4_200_000


def unlock(pdf: bytes, password: str) -> Dict[str, Any]:
    """Open a password-protected PDF and return the same PDF without the lock.

    Used for bank statements (the statement import), which are then read like
    any other PDF. pypdfium2 is already here as a casparser dependency.
    """
    import io

    import pypdfium2 as pdfium
    import pypdfium2.raw as pdfium_c

    try:
        document = pdfium.PdfDocument(pdf, password=password or None)
    except pdfium.PdfiumError as error:
        wrong = "password" in str(error).lower()
        return {"ok": False, "error": "wrong_password" if wrong else "parse_failed"}
    try:
        out = io.BytesIO()
        document.save(out, flags=pdfium_c.FPDF_REMOVE_SECURITY)
    finally:
        document.close()
    data = out.getvalue()
    if not data.startswith(b"%PDF-") or len(data) > MAX_UNLOCK_BYTES:
        return {"ok": False, "error": "parse_failed"}
    return {"ok": True, "pdf": base64.b64encode(data).decode("ascii")}


def handler(event, context):  # noqa: ARG001 - Lambda signature
    try:
        pdf = base64.b64decode(event.get("pdf") or "", validate=True)
    except Exception:  # noqa: BLE001
        return {"ok": False, "error": "bad_input"}
    if event.get("action") == "unlock":
        password = event.get("password")
        # An empty password is allowed: many banks lock a statement against
        # editing only, and such a PDF opens with no password at all.
        if not pdf or len(pdf) > MAX_UNLOCK_BYTES or not pdf.startswith(b"%PDF-") or not isinstance(password, str):
            return {"ok": False, "error": "bad_input"}
        try:
            return unlock(pdf, password[:200])
        except Exception as error:  # noqa: BLE001 - never leak details
            logger.error("pdf unlock crashed: %s", type(error).__name__)
            return {"ok": False, "error": "parse_failed"}
    pan = _clean_pan(event.get("pan"))
    passwords = [p for p in (event.get("passwords") or []) if isinstance(p, str) and p]
    if not pdf or len(pdf) > MAX_PDF_BYTES or not pdf.startswith(b"%PDF-") or not pan or not passwords:
        return {"ok": False, "error": "bad_input"}
    try:
        return parse(pdf, passwords[:5], pan)
    except Exception as error:  # noqa: BLE001 - never leak details
        logger.error("cas parser crashed: %s", type(error).__name__)
        return {"ok": False, "error": "parse_failed"}
