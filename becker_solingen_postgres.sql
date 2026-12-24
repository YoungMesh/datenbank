BEGIN;

CREATE TABLE IF NOT EXISTS abteilungen (
    id              SERIAL PRIMARY KEY,
    name            VARCHAR(100) NOT NULL UNIQUE,
    kuerzel         VARCHAR(20)  NOT NULL UNIQUE,
    erstellt_am     TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS mitarbeiter (
    id              SERIAL PRIMARY KEY,
    personalnummer  VARCHAR(20)  NOT NULL UNIQUE,
    vorname         VARCHAR(80)  NOT NULL,
    nachname        VARCHAR(80)  NOT NULL,
    email           VARCHAR(150) NOT NULL UNIQUE,
    passwort_hash   TEXT         NOT NULL,
    rolle           VARCHAR(20)  NOT NULL DEFAULT 'mitarbeiter'
                    CHECK (rolle IN ('mitarbeiter', 'vorgesetzter')),
    abteilung_id    INTEGER      REFERENCES abteilungen(id) ON DELETE SET NULL,
    aktiv           BOOLEAN      NOT NULL DEFAULT TRUE,
    letzter_login   TIMESTAMPTZ,
    erstellt_am     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    aktualisiert_am TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS benutzer_sitzungen (
    id              UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
    mitarbeiter_id  INTEGER      NOT NULL REFERENCES mitarbeiter(id) ON DELETE CASCADE,
    token_hash      TEXT         NOT NULL UNIQUE,
    ip_adresse      VARCHAR(45),
    user_agent      TEXT,
    gueltig_bis     TIMESTAMPTZ  NOT NULL,
    erstellt_am     TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS aufgaben (
    id                  SERIAL PRIMARY KEY,
    titel               VARCHAR(200) NOT NULL,
    beschreibung        TEXT,
    prioritaet          VARCHAR(20)  NOT NULL DEFAULT 'mittel'
                        CHECK (prioritaet IN ('niedrig', 'mittel', 'hoch')),
    status              VARCHAR(20)  NOT NULL DEFAULT 'offen'
                        CHECK (status IN ('offen', 'in_bearbeitung', 'erledigt')),

    zugewiesen_an_id    INTEGER      NOT NULL REFERENCES mitarbeiter(id) ON DELETE RESTRICT,

    erteilt_von_id      INTEGER      NOT NULL REFERENCES mitarbeiter(id) ON DELETE RESTRICT,

    erteilt_am          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),

    faellig_am          DATE,
    erledigt_am         TIMESTAMPTZ,
    aktualisiert_am     TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS aufgaben_kommentare (
    id              SERIAL PRIMARY KEY,
    aufgabe_id      INTEGER      NOT NULL REFERENCES aufgaben(id) ON DELETE CASCADE,
    autor_id        INTEGER      NOT NULL REFERENCES mitarbeiter(id) ON DELETE RESTRICT,
    nachricht       TEXT         NOT NULL,
    erstellt_am     TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS aufgaben_verlauf (
    id              SERIAL PRIMARY KEY,
    aufgabe_id      INTEGER      NOT NULL REFERENCES aufgaben(id) ON DELETE CASCADE,
    geaendert_von   INTEGER      NOT NULL REFERENCES mitarbeiter(id) ON DELETE RESTRICT,
    aktion          VARCHAR(50)  NOT NULL,
    alter_wert      TEXT,
    neuer_wert      TEXT,
    zeitstempel     TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_aufgaben_zugewiesen_an ON aufgaben(zugewiesen_an_id);
CREATE INDEX idx_aufgaben_erteilt_von   ON aufgaben(erteilt_von_id);
CREATE INDEX idx_aufgaben_status        ON aufgaben(status);
CREATE INDEX idx_aufgaben_erteilt_am    ON aufgaben(erteilt_am DESC);
CREATE INDEX idx_kommentare_aufgabe     ON aufgaben_kommentare(aufgabe_id);
CREATE INDEX idx_verlauf_aufgabe        ON aufgaben_verlauf(aufgabe_id);

CREATE OR REPLACE FUNCTION fn_set_aktualisiert_am()
RETURNS TRIGGER AS $$
BEGIN
    NEW.aktualisiert_am = NOW();
    IF NEW.status = 'erledigt' AND OLD.status <> 'erledigt' AND NEW.erledigt_am IS NULL THEN
        NEW.erledigt_am = NOW();
    ELSIF NEW.status <> 'erledigt' THEN
        NEW.erledigt_am = NULL;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_aufgaben_update
BEFORE UPDATE ON aufgaben
FOR EACH ROW
EXECUTE FUNCTION fn_set_aktualisiert_am();

CREATE OR REPLACE VIEW v_aufgaben_uebersicht AS
SELECT
    a.id,
    a.titel,
    a.beschreibung,
    a.prioritaet,
    a.status,
    a.faellig_am,
    a.erteilt_am,
    a.erledigt_am,
    a.aktualisiert_am,

    empf.id                                     AS empfaenger_id,
    empf.vorname || ' ' || empf.nachname        AS empfaenger_name,
    empf.rolle                                  AS empfaenger_rolle,
    abt_e.name                                  AS empfaenger_abteilung,

    erst.id                                     AS auftraggeber_id,
    erst.vorname || ' ' || erst.nachname        AS auftraggeber_name,
    erst.rolle                                  AS auftraggeber_rolle,
    abt_a.name                                  AS auftraggeber_abteilung,

    CASE
        WHEN a.zugewiesen_an_id = a.erteilt_von_id THEN 'selbst_festgelegt'
        ELSE 'vom_vorgesetzten'
    END                                         AS herkunft_typ,

    (a.zugewiesen_an_id <> a.erteilt_von_id)    AS ist_fremdauftrag

FROM aufgaben a
JOIN mitarbeiter empf       ON a.zugewiesen_an_id = empf.id
LEFT JOIN abteilungen abt_e ON empf.abteilung_id  = abt_e.id
JOIN mitarbeiter erst       ON a.erteilt_von_id   = erst.id
LEFT JOIN abteilungen abt_a ON erst.abteilung_id  = abt_a.id;

INSERT INTO abteilungen (name, kuerzel) VALUES
    ('Geschäftsführung & Produktion', 'GF-PROD'),
    ('Vertrieb & Fachhandel', 'VERT'),
    ('Galvanik & Oberflächenveredelung', 'GALV'),
    ('Qualitätsmanagement (ISO 9001/14001)', 'QM'),
    ('Logistik & Versand', 'LOG');

INSERT INTO mitarbeiter (personalnummer, vorname, nachname, email, passwort_hash, rolle, abteilung_id) VALUES
    ('BS-1001', 'Thomas', 'Becker',   't.becker@becker-solingen.de',   '$2b$12$demoHashThomasBecker2026xxxxxxxxxxxxxx', 'vorgesetzter', 1),
    ('BS-1002', 'Anna',   'Weber',    'a.weber@becker-solingen.de',    '$2b$12$demoHashAnnaWeber2026xxxxxxxxxxxxxxxxx', 'vorgesetzter', 2),
    ('BS-2001', 'Lukas',  'Meyer',    'l.meyer@becker-solingen.de',    '$2b$12$demoHashLukasMeyer2026xxxxxxxxxxxxxxxx', 'mitarbeiter',  3),
    ('BS-2002', 'Sophie', 'Klein',    's.klein@becker-solingen.de',    '$2b$12$demoHashSophieKlein2026xxxxxxxxxxxxxxx', 'mitarbeiter',  4),
    ('BS-2003', 'Jonas',  'Hoffmann', 'j.hoffmann@becker-solingen.de', '$2b$12$demoHashJonasHoffmann2026xxxxxxxxxxxxx', 'mitarbeiter',  5);

INSERT INTO aufgaben (titel, beschreibung, prioritaet, status, zugewiesen_an_id, erteilt_von_id, erteilt_am, faellig_am) VALUES
    (
        'Vitaloy-Charge #418 nickelfrei prüfen',
        'Schichtstärke und Nickelfreiheit der neuen ERBE Maniküre-Scheren Charge vor Freigabe messen.',
        'hoch',
        'in_bearbeitung',
        3,
        1,
        '2026-12-14 08:15:00+01',
        '2026-12-16'
    ),
    (
        'Galvanik-Bäder Wochenprotokoll aktualisieren',
        'pH-Werte und Temperaturkurven der Veredelungsanlage dokumentieren.',
        'mittel',
        'offen',
        3,
        3,
        '2026-12-14 09:05:00+01',
        '2026-12-18'
    ),
    (
        'ISO 14001 Audit-Unterlagen für Natural Line vorbereiten',
        'Recycling-Nachweise der plastikfreien Verpackungen für das Jahresaudit zusammenstellen.',
        'hoch',
        'offen',
        4,
        1,
        '2026-12-13 14:30:00+01',
        '2026-12-17'
    ),
    (
        'Musterkoffer Taylor of Old Bond Street für Fachhandel packen',
        '15 Präsentations-Sets für den Außendienst DACH kommissionieren und versandfertig melden.',
        'mittel',
        'offen',
        5,
        2,
        '2026-12-14 10:20:00+01',
        '2026-12-15'
    );

INSERT INTO aufgaben_kommentare (aufgabe_id, autor_id, nachricht) VALUES
    (1, 3, 'Erste 50 Stück der Charge #418 sind geprüft – alle Werte innerhalb der Toleranz.');

COMMIT;
