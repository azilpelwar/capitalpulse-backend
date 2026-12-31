"""Unit tests for the CAS parser Lambda. Synthetic data only.

Run: python -m unittest discover -s python/cas_parser   (with casparser installed)
"""
import base64
import unittest
from decimal import Decimal

from casparser.exceptions import IncorrectPasswordError
from casparser.types import (
    CASData,
    DematAccount,
    DematOwner,
    Equity,
    Folio,
    InvestorInfo,
    MutualFund,
    NSDLCASData,
    Scheme,
    SchemeValuation,
    StatementPeriod,
    TransactionData,
)

import handler

ME = "AAAAA1111A"
HUF = "BBBBB2222B"
INVESTOR = InvestorInfo(name="Test Investor", email="t@example.test", address="", mobile="")


def depository():
    return NSDLCASData(
        file_type="CDSL",
        statement_period=StatementPeriod(**{"from": "01-Sep-2026", "to": "30-Sep-2026"}),
        investor_info=INVESTOR,
        accounts=[
            DematAccount(
                name="BROKER A",
                type="CDSL",
                dp_id="12000000",
                client_id="00000001",
                folios=1,
                balance=Decimal("1500"),
                owners=[DematOwner(name="Test Investor", PAN=ME)],
                equities=[
                    Equity(isin="INE000A01010", name="ACME LTD", num_shares=Decimal("10"), price=Decimal("150"), value=Decimal("1500"), symbol="ACME", exchange="NSE")
                ],
                mutual_funds=[],
            ),
            DematAccount(
                name="BROKER A",
                type="CDSL",
                dp_id="12000000",
                client_id="00000002",
                folios=1,
                balance=Decimal("100"),
                owners=[DematOwner(name="Test HUF", PAN=HUF)],
                equities=[],
                mutual_funds=[],
            ),
            DematAccount(
                name="Mutual Fund Folios",
                type="Mutual Fund Folios",
                folios=1,
                balance=Decimal("2000"),
                owners=[DematOwner(name="Test Investor", PAN=ME)],
                equities=[],
                mutual_funds=[
                    MutualFund(isin="INF000A01011", name="SAMPLE FUND - GROWTH", amfi="100001", balance=Decimal("100.5"), nav=Decimal("19.9"), value=Decimal("2000"), folio="F123", total_cost=Decimal("1800"))
                ],
            ),
        ],
    )


def rta(pans):
    folios = []
    for i, pan in enumerate(pans):
        folios.append(
            Folio(
                folio=f"F{i}",
                amc="Sample AMC",
                PAN=pan,
                schemes=[
                    Scheme(
                        scheme="Sample Fund - Growth",
                        rta_code="X",
                        rta="CAMS",
                        isin="INF000A01011",
                        amfi="100001",
                        open=Decimal("0"),
                        close=Decimal("10"),
                        close_calculated=Decimal("10"),
                        valuation=SchemeValuation(date="20-Dec-2026", nav=Decimal("20"), value=Decimal("200"), cost=Decimal("150")),
                        transactions=[
                            TransactionData(date="05-Jan-2026", description="SIP", amount=Decimal("150"), units=Decimal("10"), nav=Decimal("15"), balance=Decimal("10"), type="PURCHASE_SIP")
                        ],
                    )
                ],
            )
        )
    return CASData(
        statement_period=StatementPeriod(**{"from": "01-Jan-1990", "to": "20-Dec-2026"}),
        folios=folios,
        investor_info=INVESTOR,
        cas_type="DETAILED",
        file_type="CAMS",
    )


class ParseTests(unittest.TestCase):
    def test_keeps_only_this_pans_depository_accounts(self):
        out = handler.parse(b"%PDF-", [ME], ME, reader=lambda pdf, pw: depository())
        self.assertTrue(out["ok"])
        self.assertEqual(out["issuer"], "CDSL")
        self.assertEqual(out["periodTo"], "2026-09-30")
        self.assertEqual(out["skippedOtherInvestor"], 1)
        kinds = [a["kind"] for a in out["accounts"]]
        self.assertEqual(kinds, ["demat", "mf_folios"])
        self.assertEqual(out["accounts"][0]["clientId"], "00000001")
        self.assertEqual(out["accounts"][0]["equities"][0]["units"], "10")
        self.assertEqual(out["accounts"][1]["mutualFunds"][0]["folio"], "F123")
        self.assertEqual([a["reportedValue"] for a in out["accounts"]], ["1500", "2000"])
        self.assertNotIn(ME, str(out))

    def test_tries_passwords_in_order(self):
        def reader(pdf, pw):
            if pw != "second":
                raise IncorrectPasswordError("nope")
            return depository()

        out = handler.parse(b"%PDF-", ["first", "second"], ME, reader=reader)
        self.assertEqual(out["passwordIndex"], 1)

    def test_wrong_password_for_every_candidate(self):
        def reader(pdf, pw):
            raise IncorrectPasswordError("nope")

        self.assertEqual(handler.parse(b"%PDF-", ["a", "b"], ME, reader=reader), {"ok": False, "error": "wrong_password"})

    def test_rta_folios_filtered_by_pan(self):
        out = handler.parse(b"%PDF-", ["x"], ME, reader=lambda pdf, pw: rta([ME, HUF]))
        self.assertEqual(out["issuer"], "CAMS")
        self.assertEqual(out["casType"], "DETAILED")
        self.assertEqual(len(out["folios"]), 1)
        self.assertEqual(out["skippedOtherInvestor"], 1)
        folio = out["folios"][0]
        self.assertEqual(folio["valuationDate"], "2026-12-20")
        self.assertEqual(folio["transactions"][0]["type"], "PURCHASE_SIP")
        self.assertEqual(folio["transactions"][0]["date"], "2026-01-05")

    def test_rta_folio_without_pan_kept_only_for_single_investor(self):
        out = handler.parse(b"%PDF-", ["x"], ME, reader=lambda pdf, pw: rta([None, ME]))
        self.assertEqual(len(out["folios"]), 2)
        out = handler.parse(b"%PDF-", ["x"], ME, reader=lambda pdf, pw: rta([None, HUF]))
        self.assertEqual(len(out["folios"]), 0)

    def test_handler_rejects_bad_input(self):
        self.assertEqual(handler.handler({"pdf": "", "passwords": ["x"], "pan": ME}, None)["error"], "bad_input")
        pdf = base64.b64encode(b"%PDF-1.7").decode()
        self.assertEqual(handler.handler({"pdf": pdf, "passwords": ["x"], "pan": "nope"}, None)["error"], "bad_input")
        self.assertEqual(handler.handler({"pdf": pdf, "passwords": [], "pan": ME}, None)["error"], "bad_input")

    def test_handler_never_raises(self):
        pdf = base64.b64encode(b"%PDF-1.7 not really").decode()
        out = handler.handler({"pdf": pdf, "passwords": ["x"], "pan": ME}, None)
        self.assertFalse(out["ok"])



def locked_pdf(password):
    """A one-page PDF locked with `password`, built by hand (RC4, 40-bit) so the test needs no extra library."""
    import hashlib

    pad = bytes.fromhex("28BF4E5E4E758A4164004E56FFFA01082E2E00B6D0683E802F0CA9FE6453697A")

    def rc4(key, data):
        s = list(range(256))
        j = 0
        for i in range(256):
            j = (j + s[i] + key[i % len(key)]) % 256
            s[i], s[j] = s[j], s[i]
        i = j = 0
        out = bytearray()
        for byte in data:
            i = (i + 1) % 256
            j = (j + s[i]) % 256
            s[i], s[j] = s[j], s[i]
            out.append(byte ^ s[(s[i] + s[j]) % 256])
        return bytes(out)

    user = (password.encode("latin1") + pad)[:32]
    owner = rc4(hashlib.md5(user).digest()[:5], user)
    file_id = b"0123456789abcdef"
    permissions = -4
    key = hashlib.md5(user + owner + permissions.to_bytes(4, "little", signed=True) + file_id).digest()[:5]
    u = rc4(key, pad)
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>",
        b"<< /Filter /Standard /V 1 /R 2 /O <" + owner.hex().encode() + b"> /U <" + u.hex().encode() + b"> /P -4 >>",
    ]
    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for number, body in enumerate(objects, start=1):
        offsets.append(len(out))
        out += b"%d 0 obj\n" % number + body + b"\nendobj\n"
    xref = len(out)
    out += b"xref\n0 5\n0000000000 65535 f \n" + b"".join(b"%010d 00000 n \n" % o for o in offsets)
    out += b"trailer\n<< /Size 5 /Root 1 0 R /Encrypt 4 0 R /ID [<" + file_id.hex().encode() + b"> <" + file_id.hex().encode() + b">] >>\n"
    out += b"startxref\n%d\n%%%%EOF\n" % xref
    return bytes(out)


class UnlockTest(unittest.TestCase):
    def event(self, password):
        return {"action": "unlock", "pdf": base64.b64encode(locked_pdf("open-sesame")).decode(), "password": password}

    def test_right_password_returns_an_unlocked_pdf(self):
        result = handler.handler(self.event("open-sesame"), None)
        self.assertTrue(result["ok"])
        unlocked = base64.b64decode(result["pdf"])
        self.assertTrue(unlocked.startswith(b"%PDF-"))
        self.assertNotIn(b"/Encrypt", unlocked)

    def test_wrong_password(self):
        self.assertEqual(handler.handler(self.event("nope"), None), {"ok": False, "error": "wrong_password"})

    def test_no_password_opens_a_pdf_locked_against_editing_only(self):
        event = {"action": "unlock", "pdf": base64.b64encode(locked_pdf("")).decode(), "password": ""}
        result = handler.handler(event, None)
        self.assertTrue(result["ok"])
        self.assertNotIn(b"/Encrypt", base64.b64decode(result["pdf"]))

    def test_no_password_for_a_pdf_that_needs_one(self):
        self.assertEqual(handler.handler(self.event(""), None), {"ok": False, "error": "wrong_password"})

    def test_missing_password_or_not_a_pdf(self):
        self.assertEqual(handler.handler({**self.event(""), "password": None}, None), {"ok": False, "error": "bad_input"})
        bad = {"action": "unlock", "pdf": base64.b64encode(b"hello").decode(), "password": "x"}
        self.assertEqual(handler.handler(bad, None), {"ok": False, "error": "bad_input"})

if __name__ == "__main__":
    unittest.main()
