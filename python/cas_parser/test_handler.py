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


if __name__ == "__main__":
    unittest.main()
