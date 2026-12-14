from __future__ import annotations

from typing import Any

import pytest
from conftest import QueueSession, Response

from shelter_importer.config import BBR_GRAPHQL_URL, DAR_GRAPHQL_URL, ImportConfig
from shelter_importer.datafordeler import (
    BBR_QUERY,
    DAR_HOUSE_NUMBER_QUERY,
    DAR_POSTAL_HOUSE_QUERY,
    DAR_POSTAL_QUERY,
    DAR_ROAD_QUERY,
    POSTAL_RECHECK_DAYS,
    POSTAL_RECHECK_MAX_PAGES,
    DatafordelerError,
    DatafordelerSource,
    GraphqlClient,
)


def config() -> ImportConfig:
    return ImportConfig("secret", None, None, page_size=2, retry_base_seconds=0.01)


def test_current_endpoint_urls_and_schema_field_names() -> None:
    assert BBR_GRAPHQL_URL == "https://graphql.datafordeler.dk/BBR/v3"
    assert DAR_GRAPHQL_URL == "https://graphql.datafordeler.dk/DAR/v3"
    assert "/v1" not in BBR_QUERY + DAR_HOUSE_NUMBER_QUERY + DAR_ROAD_QUERY + DAR_POSTAL_QUERY
    for field in (
        "kommunekode",
        "husnummer",
        "byg021BygningensAnvendelse",
        "byg069Sikringsrumpladser",
        "byg404Koordinat",
    ):
        assert field in BBR_QUERY


def test_retry_is_bounded_for_5xx_and_not_used_for_4xx() -> None:
    session = QueueSession([Response(503), Response(200, {"data": {"ok": True}})])
    client = GraphqlClient(
        BBR_GRAPHQL_URL,
        "secret",
        timeout=1,
        max_attempts=4,
        retry_base_seconds=0.01,
        session=session,  # type: ignore[arg-type]
        sleep=lambda _: None,
        jitter=lambda: 0,
    )
    assert client.query("Test", "query Test { ok }", {}) == {"ok": True}
    assert len(session.calls) == 2
    assert session.calls[0]["params"] == {"apiKey": "secret"}

    bad = QueueSession([Response(404)])
    client.session = bad  # type: ignore[assignment]
    with pytest.raises(DatafordelerError, match="non-retryable HTTP 404"):
        client.query("Test", "query Test { ok }", {})
    assert len(bad.calls) == 1


class FakeClient:
    def __init__(self, payloads: dict[str, list[dict[str, Any]]]) -> None:
        self.payloads = payloads
        self.statuses_seen = {200}
        self.calls: list[tuple[str, dict[str, Any]]] = []

    def query(self, operation: str, query: str, variables: dict[str, Any]) -> dict[str, Any]:
        self.calls.append((operation, variables))
        return self.payloads[operation].pop(0)


def connection(
    root: str, nodes: list[dict[str, Any]], next_cursor: str | None = None
) -> dict[str, Any]:
    return {
        root: {
            "nodes": nodes,
            "pageInfo": {"hasNextPage": next_cursor is not None, "endCursor": next_cursor},
        }
    }


def test_graphql_mapping_links_bbr_dar_and_maps_coordinates_and_application_code() -> None:
    bbr = FakeClient(
        {
            "FetchBbrShelters": [
                connection(
                    "BBR_Bygning",
                    [
                        {
                            "id_lokalId": "building-1",
                            "kommunekode": "0101",
                            "status": "6",
                            "husnummer": "house-1",
                            "byg007Bygningsnummer": 1,
                            "byg021BygningensAnvendelse": "390",
                            "byg069Sikringsrumpladser": 42,
                            "byg404Koordinat": {"wkt": "POINT (724000 6176000)"},
                        }
                    ],
                )
            ]
        }
    )
    dar = FakeClient(
        {
            "FetchDarHouseNumbers": [
                connection(
                    "DAR_Husnummer",
                    [
                        {
                            "id_lokalId": "house-1",
                            "status": "3",
                            "husnummertekst": "1",
                            "navngivenVej": "road-1",
                            "postnummer": "postal-1",
                        }
                    ],
                )
            ],
            "FetchDarRoads": [
                connection("DAR_NavngivenVej", [{"id_lokalId": "road-1", "vejnavn": "Testvej"}])
            ],
            "FetchDarPostalCodes": [
                connection(
                    "DAR_Postnummer",
                    [{"id_lokalId": "postal-1", "postnr": "1000", "navn": "København K"}],
                )
            ],
        }
    )
    source = DatafordelerSource(config(), bbr_client=bbr, dar_client=dar)  # type: ignore[arg-type]
    page = next(source.pages(snapshot_at="2026-07-13T12:00:00Z"))
    assert len(page.records) == 1
    record = page.records[0]
    assert record.canonical_source_reference == "building-1"
    assert record.municipality.code == "0101"
    assert record.address_line1 == "Testvej 1"
    assert record.capacity == 42
    assert record.source_application_code == "390"
    assert record.status == "under_review"
    assert record.latitude is not None and record.longitude is not None
    assert page.fetched_bbr_records == 1
    assert page.eligible_bbr_records == 1
    assert page.dar_missing_records == 0
    assert page.mapping_failure_records == 0


@pytest.mark.parametrize(
    "wkt",
    [
        "POINT (1.2.3 6176000)",
        "POINT (724000 6176000.5.1)",
        "POINT (+-724000 6176000)",
        "POINT (. -)",
        "POINT (0 0)",
        "POINT (6176000 724000)",
        "POINT (12.5 55.7)",
        "POINT (724000 5900000)",
        "POINT (724000 6500000)",
        "POINT (300000 6176000)",
        "POINT (990000 6176000)",
        "POINT (" + "9" * 400 + " 6176000)",
        "POINT (724000)",
        "",
    ],
)
def test_malformed_or_foreign_points_give_no_position(wkt: str) -> None:
    source = DatafordelerSource(config(), bbr_client=FakeClient({}), dar_client=FakeClient({}))  # type: ignore[arg-type]
    assert source._coordinates({"wkt": wkt}) == (None, None)


@pytest.mark.parametrize(
    "wkt",
    [
        "POINT (724000 6176000)",  # Copenhagen
        "POINT (445000 6150000)",  # Blåvand, near the western bound
        "POINT (880000 6125000)",  # Bornholm, near the eastern bound
        "POINT (590000 6400000)",  # Skagen
        "POINT (680000 6050000)",  # Gedser
    ],
)
def test_points_in_denmark_keep_their_position(wkt: str) -> None:
    source = DatafordelerSource(config(), bbr_client=FakeClient({}), dar_client=FakeClient({}))  # type: ignore[arg-type]
    latitude, longitude = source._coordinates({"wkt": wkt})
    assert latitude is not None and longitude is not None
    assert 54 <= latitude <= 58
    assert 8 <= longitude <= 15.3


@pytest.mark.parametrize("wkt", ["POINT (1.2.3 6176000)", "POINT (0 0)"])
def test_a_registration_with_an_unusable_point_is_imported_without_a_position(wkt: str) -> None:
    bbr = FakeClient(
        {
            "FetchBbrShelters": [
                connection(
                    "BBR_Bygning",
                    [
                        {
                            "id_lokalId": "building-1",
                            "kommunekode": "0101",
                            "status": "6",
                            "husnummer": "house-1",
                            "byg007Bygningsnummer": 1,
                            "byg021BygningensAnvendelse": "390",
                            "byg069Sikringsrumpladser": 42,
                            "byg404Koordinat": {"wkt": wkt},
                        }
                    ],
                )
            ]
        }
    )
    dar = FakeClient(
        {
            "FetchDarHouseNumbers": [
                connection(
                    "DAR_Husnummer",
                    [
                        {
                            "id_lokalId": "house-1",
                            "status": "3",
                            "husnummertekst": "1",
                            "navngivenVej": "road-1",
                            "postnummer": "postal-1",
                        }
                    ],
                )
            ],
            "FetchDarRoads": [
                connection("DAR_NavngivenVej", [{"id_lokalId": "road-1", "vejnavn": "Testvej"}])
            ],
            "FetchDarPostalCodes": [
                connection(
                    "DAR_Postnummer",
                    [{"id_lokalId": "postal-1", "postnr": "1000", "navn": "København K"}],
                )
            ],
        }
    )
    source = DatafordelerSource(config(), bbr_client=bbr, dar_client=dar)  # type: ignore[arg-type]
    page = next(source.pages(snapshot_at="2026-07-13T12:00:00Z"))
    assert len(page.records) == 1
    assert page.records[0].canonical_source_reference == "building-1"
    assert page.records[0].latitude is None and page.records[0].longitude is None
    assert page.mapping_failure_records == 0


def test_mapping_counters_include_eligible_bbr_rows_without_current_dar_address() -> None:
    bbr = FakeClient(
        {
            "FetchBbrShelters": [
                connection(
                    "BBR_Bygning",
                    [
                        {
                            "id_lokalId": "building-without-address",
                            "kommunekode": "0101",
                            "status": "6",
                            "husnummer": "missing-house",
                            "byg021BygningensAnvendelse": "390",
                            "byg069Sikringsrumpladser": 42,
                            "byg404Koordinat": None,
                        }
                    ],
                )
            ]
        }
    )
    dar = FakeClient(
        {
            "FetchDarHouseNumbers": [connection("DAR_Husnummer", [])],
            "FetchDarRoads": [],
            "FetchDarPostalCodes": [],
        }
    )
    source = DatafordelerSource(config(), bbr_client=bbr, dar_client=dar)  # type: ignore[arg-type]

    page = next(source.pages(snapshot_at="2026-07-13T12:00:00Z"))

    assert page.records == []
    assert page.eligible_bbr_records == 1
    assert page.dar_missing_records == 1
    assert page.mapping_failure_records == 0
    assert len(page.warnings) == 1


def test_bbr_cursor_pagination_is_deterministic() -> None:
    bbr = FakeClient(
        {
            "FetchBbrShelters": [
                connection("BBR_Bygning", [], "cursor-1"),
                connection("BBR_Bygning", []),
            ]
        }
    )
    dar = FakeClient({})
    source = DatafordelerSource(config(), bbr_client=bbr, dar_client=dar)  # type: ignore[arg-type]
    pages = list(source.pages(snapshot_at="fixed", after=None))
    assert len(pages) == 1
    assert pages[0].source_pages == 2
    assert bbr.calls[0][1]["after"] is None
    assert bbr.calls[1][1]["after"] == "cursor-1"
    assert all(call[1]["registreringstid"] == "fixed" for call in bbr.calls)


def test_postal_areas_cover_every_dar_postcode_and_complete_only_the_missing() -> None:
    dar = FakeClient(
        {
            "FetchAllDarPostalCodes": [
                connection(
                    "DAR_Postnummer",
                    [
                        {"id_lokalId": "p-1000", "postnr": "1000", "navn": "København K"},
                        {"id_lokalId": "p-6857", "postnr": "6857", "navn": "Blåvand"},
                    ],
                    "cursor-1",
                ),
                connection(
                    "DAR_Postnummer",
                    [{"id_lokalId": "p-x", "postnr": "12", "navn": "Ugyldig"}],
                ),
            ],
            "FetchDarHouseInPostalCode": [
                connection(
                    "DAR_Husnummer",
                    [{"id_lokalId": "h-1", "adgangspunkt": "a-1"}, {"id_lokalId": "h-2"}],
                ),
            ],
            "FetchDarAddressPoints": [
                connection(
                    "DAR_Adressepunkt",
                    [{"id_lokalId": "a-1", "position": {"wkt": "POINT(445000 6158000)"}}],
                ),
            ],
        }
    )
    # The building at h-2 gives the municipality; h-1 has none in BBR.
    bbr = FakeClient(
        {
            "FetchBbrMunicipalityForHouses": [
                connection("BBR_Bygning", [{"husnummer": "h-2", "kommunekode": "573"}]),
            ],
        }
    )
    source = DatafordelerSource(config(), bbr_client=bbr, dar_client=dar)  # type: ignore[arg-type]

    rows = source.postal_areas(snapshot_at="2026-10-02T00:00:00Z", complete={"1000"})

    assert [row["postnr"] for row in rows] == ["1000", "6857"]
    assert rows[0]["latitude"] is None and rows[0]["municipality_codes"] == []
    assert 55 < rows[1]["latitude"] < 56 and 8 < rows[1]["longitude"] < 9.5
    assert rows[1]["municipality_codes"] == ["0573"]
    house_calls = [call for call in dar.calls if call[0] == "FetchDarHouseInPostalCode"]
    assert [call[1]["postnummer"] for call in house_calls] == ["p-6857"]
    assert bbr.calls[0][1]["ids"] == ["h-1", "h-2"]
    # 100 addresses per postcode, so a postcode across a municipal border shows both sides.
    assert "first: 100" in DAR_POSTAL_HOUSE_QUERY


def test_postal_areas_rechecks_complete_postcodes_on_rotation() -> None:
    def run(snapshot_at: str) -> list[str]:
        dar = FakeClient(
            {
                "FetchAllDarPostalCodes": [
                    connection(
                        "DAR_Postnummer",
                        [{"id_lokalId": "p-6100", "postnr": "6100", "navn": "Haderslev"}],
                    ),
                ],
                "FetchDarHouseInPostalCode": [connection("DAR_Husnummer", [])],
            }
        )
        source = DatafordelerSource(config(), bbr_client=FakeClient({}), dar_client=dar)  # type: ignore[arg-type]
        source.postal_areas(snapshot_at=snapshot_at, complete={"6100"})
        return [
            call[1]["postnummer"] for call in dar.calls if call[0] == "FetchDarHouseInPostalCode"
        ]

    # 2026-10-11 is the day 6100 comes round: 6100 % 30 == ordinal % 30.
    assert POSTAL_RECHECK_DAYS == 30
    assert run("2026-10-11T00:00:00Z") == ["p-6100"]
    assert run("2026-10-12T00:00:00Z") == []


def test_postal_area_query_follows_pages() -> None:
    dar = FakeClient(
        {
            "FetchAllDarPostalCodes": [
                connection(
                    "DAR_Postnummer",
                    [
                        {"id_lokalId": "p-6100", "postnr": "6100", "navn": "Haderslev"},
                        {"id_lokalId": "p-6200", "postnr": "6200", "navn": "Aabenraa"},
                    ],
                ),
            ],
            "FetchDarHouseInPostalCode": [
                # 6100: two pages.
                connection("DAR_Husnummer", [{"id_lokalId": "h-1", "adgangspunkt": "a-1"}], "c-1"),
                connection("DAR_Husnummer", [{"id_lokalId": "h-2"}]),
                # 6200: pages without end; only POSTAL_RECHECK_MAX_PAGES are read.
                *[
                    connection("DAR_Husnummer", [{"id_lokalId": f"g-{index}"}], f"d-{index}")
                    for index in range(POSTAL_RECHECK_MAX_PAGES + 3)
                ],
            ],
            "FetchDarAddressPoints": [
                connection(
                    "DAR_Adressepunkt",
                    [{"id_lokalId": "a-1", "position": {"wkt": "POINT(530000 6125000)"}}],
                ),
            ],
        }
    )
    bbr = FakeClient(
        {
            "FetchBbrMunicipalityForHouses": [
                connection(
                    "BBR_Bygning",
                    [
                        {"husnummer": "h-1", "kommunekode": "510"},
                        {"husnummer": "h-2", "kommunekode": "580"},
                    ],
                ),
            ],
        }
    )
    source = DatafordelerSource(config(), bbr_client=bbr, dar_client=dar)  # type: ignore[arg-type]

    rows = source.postal_areas(snapshot_at="2026-10-02T00:00:00Z", complete=set())

    assert rows[0]["municipality_codes"] == ["0510", "0580"]
    house_calls = [call[1] for call in dar.calls if call[0] == "FetchDarHouseInPostalCode"]
    assert [(call["postnummer"], call["after"]) for call in house_calls[:2]] == [
        ("p-6100", None),
        ("p-6100", "c-1"),
    ]
    assert len([call for call in house_calls if call["postnummer"] == "p-6200"]) == (
        POSTAL_RECHECK_MAX_PAGES
    )
    assert "$after: String" in DAR_POSTAL_HOUSE_QUERY


def test_a_failed_municipality_lookup_keeps_the_positions() -> None:
    class FailingBbr(FakeClient):
        def query(self, operation: str, query: str, variables: dict[str, Any]) -> dict[str, Any]:
            self.calls.append((operation, variables))
            raise DatafordelerError("unknown filter husnummer")

    dar = FakeClient(
        {
            "FetchAllDarPostalCodes": [
                connection(
                    "DAR_Postnummer", [{"id_lokalId": "p-9940", "postnr": "9940", "navn": "Læsø"}]
                ),
            ],
            "FetchDarHouseInPostalCode": [
                connection("DAR_Husnummer", [{"id_lokalId": "h-1", "adgangspunkt": "a-1"}]),
            ],
            "FetchDarAddressPoints": [
                connection(
                    "DAR_Adressepunkt",
                    [{"id_lokalId": "a-1", "position": {"wkt": "POINT(615000 6350000)"}}],
                ),
            ],
        }
    )
    source = DatafordelerSource(config(), bbr_client=FailingBbr({}), dar_client=dar)  # type: ignore[arg-type]

    rows = source.postal_areas(snapshot_at="2026-10-02T00:00:00Z", complete=set())

    assert rows[0]["latitude"] is not None
    assert rows[0]["municipality_codes"] == []


def test_postal_position_lookups_stop_after_repeated_failures() -> None:
    class FailingHouses(FakeClient):
        def query(self, operation: str, query: str, variables: dict[str, Any]) -> dict[str, Any]:
            if operation == "FetchDarHouseInPostalCode":
                self.calls.append((operation, variables))
                raise DatafordelerError("unknown field adgangspunkt")
            return super().query(operation, query, variables)

    nodes = [
        {"id_lokalId": f"p-{index}", "postnr": f"{5000 + index}", "navn": f"By {index}"}
        for index in range(30)
    ]
    dar = FailingHouses({"FetchAllDarPostalCodes": [connection("DAR_Postnummer", nodes)]})
    source = DatafordelerSource(config(), bbr_client=FakeClient({}), dar_client=dar)  # type: ignore[arg-type]

    rows = source.postal_areas(snapshot_at="2026-10-02T00:00:00Z", complete=set())

    assert len(rows) == 30
    assert all(row["latitude"] is None for row in rows)
    assert len([call for call in dar.calls if call[0] == "FetchDarHouseInPostalCode"]) == 10
