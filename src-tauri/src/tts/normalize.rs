//! Text normalization for the Silero voices, which read only Russian letters and punctuation:
//! numbers, Roman numerals, dates, units and common abbreviations become words.
//!
//! Numerals agree with what they belong to, found by simple rules rather than a morphological
//! analyzer: a written ending (`5-го`, `XX-м`, `1990-х`), the noun after them (`XIX века`,
//! `в 1912 году`, `II мировой войны`), the noun or name before a Roman numeral (`глава IV`,
//! `Петра I`), a month (`1 мая`), a unit (`5 %`, `3 км`) or the preposition before them. Anything
//! else is read as a cardinal in the nominative.

use super::numerals::{
    self, CASES, Case, Form, Gender, cardinal, forms_for_suffix, ordinal, plural_index, roman_value,
};
use regex::Regex;
use std::sync::OnceLock;

#[derive(Debug, Clone, PartialEq)]
enum Kind {
    Word,
    Number,
    /// Value of a Roman numeral
    Roman(u64),
    Space,
    Punct,
}

#[derive(Debug, Clone)]
struct Tok {
    kind: Kind,
    text: String,
    /// Written ending of a numeral: `го` of `5-го`
    suffix: Option<String>,
    /// Replacement chosen for the token (numerals and the abbreviations they consume)
    out: Option<String>,
}

impl Tok {
    fn new(kind: Kind, text: String) -> Self {
        Tok {
            kind,
            text,
            suffix: None,
            out: None,
        }
    }
    fn lower(&self) -> String {
        self.text.to_lowercase()
    }
    fn is_numeral(&self) -> bool {
        matches!(self.kind, Kind::Number | Kind::Roman(_))
    }
}

fn is_letter(c: char) -> bool {
    c.is_alphabetic() || c == '\u{301}'
}

fn is_cyrillic(c: char) -> bool {
    matches!(c, 'а'..='я' | 'А'..='Я' | 'ё' | 'Ё')
}

fn tokenize(text: &str) -> Vec<Tok> {
    let chars: Vec<char> = text.chars().collect();
    let mut toks = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        let start = i;
        let kind = if c.is_ascii_digit() {
            while i < chars.len() && chars[i].is_ascii_digit() {
                i += 1;
            }
            Kind::Number
        } else if is_letter(c) {
            while i < chars.len() && is_letter(chars[i]) {
                i += 1;
            }
            Kind::Word
        } else if c.is_whitespace() {
            while i < chars.len() && chars[i].is_whitespace() {
                i += 1;
            }
            Kind::Space
        } else {
            i += 1;
            Kind::Punct
        };
        toks.push(Tok::new(kind, chars[start..i].iter().collect()));
    }
    toks
}

/// Digit groups (`1 000 000`), decimals (`3,5`), times (`10:30`) and dates (`01.05.1912`) are
/// joined into one token before the numerals are read.
fn merge_numbers(toks: Vec<Tok>) -> Vec<Tok> {
    let mut out: Vec<Tok> = Vec::new();
    let mut i = 0;
    while i < toks.len() {
        let t = &toks[i];
        if t.kind == Kind::Number {
            // 1 000 000: groups of exactly three digits after a short head, single spaces between
            let mut digits = t.text.clone();
            let mut j = i;
            if digits.len() <= 3 {
                while j + 2 < toks.len()
                    && toks[j + 1].kind == Kind::Space
                    && toks[j + 1].text.chars().count() == 1
                    && toks[j + 2].kind == Kind::Number
                    && toks[j + 2].text.len() == 3
                    && !(j + 3 < toks.len()
                        && toks[j + 3].kind == Kind::Punct
                        && toks[j + 3].text == ",")
                {
                    digits.push_str(&toks[j + 2].text);
                    j += 2;
                }
            }
            if j > i {
                out.push(Tok::new(Kind::Number, digits));
                i = j + 1;
                continue;
            }
            let punct = |k: usize, p: &str| {
                toks.get(k)
                    .is_some_and(|x| x.kind == Kind::Punct && x.text == p)
            };
            let number = |k: usize| toks.get(k).filter(|x| x.kind == Kind::Number);
            // Date dd.mm.yyyy
            if let (true, Some(m), true, Some(y)) = (
                punct(i + 1, "."),
                number(i + 2),
                punct(i + 3, "."),
                number(i + 4),
            ) && t.text.len() <= 2
                && m.text.len() <= 2
                && (y.text.len() == 4 || y.text.len() == 2)
                && let (Ok(d), Ok(mo)) = (t.text.parse::<u64>(), m.text.parse::<u64>())
                && (1..=31).contains(&d)
                && (1..=12).contains(&mo)
            {
                let year: u64 = y.text.parse().unwrap_or(0);
                let year = if y.text.len() == 2 { 1900 + year } else { year };
                let mut tok = Tok::new(Kind::Punct, String::new());
                tok.out = Some(format!(
                    "{} {} {} года",
                    ordinal(d, Case::Nom, Form::Sg(Gender::Neut)),
                    MONTHS_GEN[(mo - 1) as usize],
                    ordinal(year, Case::Gen, Form::Sg(Gender::Masc))
                ));
                out.push(tok);
                i += 5;
                continue;
            }
            // Time hh:mm
            if punct(i + 1, ":")
                && let Some(m) = number(i + 2)
                && t.text.len() <= 2
                && m.text.len() == 2
                && t.text.parse::<u64>().is_ok_and(|h| h < 24)
                && m.text.parse::<u64>().is_ok_and(|x| x < 60)
            {
                let h: u64 = t.text.parse().unwrap_or(0);
                let mm: u64 = m.text.parse().unwrap_or(0);
                let minutes = if mm == 0 {
                    "ноль ноль".to_string()
                } else if mm < 10 {
                    format!("ноль {}", cardinal(mm, Gender::Fem))
                } else {
                    cardinal(mm, Gender::Fem)
                };
                let mut tok = Tok::new(Kind::Punct, String::new());
                tok.out = Some(format!("{} {minutes}", cardinal(h, Gender::Masc)));
                out.push(tok);
                i += 3;
                continue;
            }
            // Decimal 3,5 (no spaces around the comma)
            if punct(i + 1, ",")
                && let Some(f) = number(i + 2)
                && f.text.len() <= 6
            {
                let mut tok = Tok::new(Kind::Number, format!("{},{}", t.text, f.text));
                tok.out = None;
                out.push(tok);
                i += 3;
                continue;
            }
        }
        out.push(toks[i].clone());
        i += 1;
    }
    out
}

const MONTHS_GEN: [&str; 12] = [
    "января",
    "февраля",
    "марта",
    "апреля",
    "мая",
    "июня",
    "июля",
    "августа",
    "сентября",
    "октября",
    "ноября",
    "декабря",
];

/// Nouns that numerals are read as ordinals with, and their forms: singular and plural in
/// nominative, genitive, dative, accusative, instrumental, prepositional (`/` separates variants).
const NOUNS: &[(&str, Gender, &str, &str)] = &[
    (
        "год",
        Gender::Masc,
        "год|года|году|год|годом|году/годе",
        "годы|годов/лет|годам|годы|годами|годах",
    ),
    (
        "век",
        Gender::Masc,
        "век|века|веку|век|веком|веке/веку",
        "века|веков|векам|века|веками|веках",
    ),
    (
        "тысячелетие",
        Gender::Neut,
        "тысячелетие|тысячелетия|тысячелетию|тысячелетие|тысячелетием|тысячелетии",
        "тысячелетия|тысячелетий|тысячелетиям|тысячелетия|тысячелетиями|тысячелетиях",
    ),
    (
        "столетие",
        Gender::Neut,
        "столетие|столетия|столетию|столетие|столетием|столетии",
        "столетия|столетий|столетиям|столетия|столетиями|столетиях",
    ),
    (
        "глава",
        Gender::Fem,
        "глава|главы|главе|главу|главой/главою|главе",
        "главы|глав|главам|главы|главами|главах",
    ),
    (
        "том",
        Gender::Masc,
        "том|тома|тому|том|томом|томе",
        "тома|томов|томам|тома|томами|томах",
    ),
    (
        "часть",
        Gender::Fem,
        "часть|части|части|часть|частью|части",
        "части|частей|частям|части|частями|частях",
    ),
    (
        "книга",
        Gender::Fem,
        "книга|книги|книге|книгу|книгой|книге",
        "книги|книг|книгам|книги|книгами|книгах",
    ),
    (
        "раздел",
        Gender::Masc,
        "раздел|раздела|разделу|раздел|разделом|разделе",
        "разделы|разделов|разделам|разделы|разделами|разделах",
    ),
    (
        "съезд",
        Gender::Masc,
        "съезд|съезда|съезду|съезд|съездом|съезде",
        "съезды|съездов|съездам|съезды|съездами|съездах",
    ),
    (
        "созыв",
        Gender::Masc,
        "созыв|созыва|созыву|созыв|созывом|созыве",
        "созывы|созывов|созывам|созывы|созывами|созывах",
    ),
    (
        "класс",
        Gender::Masc,
        "класс|класса|классу|класс|классом|классе",
        "классы|классов|классам|классы|классами|классах",
    ),
    (
        "курс",
        Gender::Masc,
        "курс|курса|курсу|курс|курсом|курсе",
        "курсы|курсов|курсам|курсы|курсами|курсах",
    ),
    (
        "этаж",
        Gender::Masc,
        "этаж|этажа|этажу|этаж|этажом|этаже",
        "этажи|этажей|этажам|этажи|этажами|этажах",
    ),
    (
        "квартал",
        Gender::Masc,
        "квартал|квартала|кварталу|квартал|кварталом|квартале",
        "кварталы|кварталов|кварталам|кварталы|кварталами|кварталах",
    ),
    (
        "сезон",
        Gender::Masc,
        "сезон|сезона|сезону|сезон|сезоном|сезоне",
        "сезоны|сезонов|сезонам|сезоны|сезонами|сезонах",
    ),
    (
        "эпизод",
        Gender::Masc,
        "эпизод|эпизода|эпизоду|эпизод|эпизодом|эпизоде",
        "эпизоды|эпизодов|эпизодам|эпизоды|эпизодами|эпизодах",
    ),
    (
        "акт",
        Gender::Masc,
        "акт|акта|акту|акт|актом|акте",
        "акты|актов|актам|акты|актами|актах",
    ),
    (
        "пленум",
        Gender::Masc,
        "пленум|пленума|пленуму|пленум|пленумом|пленуме",
        "пленумы|пленумов|пленумам|пленумы|пленумами|пленумах",
    ),
    (
        "конгресс",
        Gender::Masc,
        "конгресс|конгресса|конгрессу|конгресс|конгрессом|конгрессе",
        "конгрессы|конгрессов|конгрессам|конгрессы|конгрессами|конгрессах",
    ),
    (
        "собор",
        Gender::Masc,
        "собор|собора|собору|собор|собором|соборе",
        "соборы|соборов|соборам|соборы|соборами|соборах",
    ),
    (
        "тур",
        Gender::Masc,
        "тур|тура|туру|тур|туром|туре",
        "туры|туров|турам|туры|турами|турах",
    ),
    (
        "этап",
        Gender::Masc,
        "этап|этапа|этапу|этап|этапом|этапе",
        "этапы|этапов|этапам|этапы|этапами|этапах",
    ),
    (
        "раунд",
        Gender::Masc,
        "раунд|раунда|раунду|раунд|раундом|раунде",
        "раунды|раундов|раундам|раунды|раундами|раундах",
    ),
    (
        "отдел",
        Gender::Masc,
        "отдел|отдела|отделу|отдел|отделом|отделе",
        "отделы|отделов|отделам|отделы|отделами|отделах",
    ),
    (
        "пункт",
        Gender::Masc,
        "пункт|пункта|пункту|пункт|пунктом|пункте",
        "пункты|пунктов|пунктам|пункты|пунктами|пунктах",
    ),
    (
        "параграф",
        Gender::Masc,
        "параграф|параграфа|параграфу|параграф|параграфом|параграфе",
        "параграфы|параграфов|параграфам|параграфы|параграфами|параграфах",
    ),
    (
        "полк",
        Gender::Masc,
        "полк|полка|полку|полк|полком|полку/полке",
        "полки|полков|полкам|полки|полками|полках",
    ),
    (
        "интернационал",
        Gender::Masc,
        "интернационал|интернационала|интернационалу|интернационал|интернационалом|интернационале",
        "интернационалы|интернационалов|интернационалам|интернационалы|интернационалами|интернационалах",
    ),
    (
        "сцена",
        Gender::Fem,
        "сцена|сцены|сцене|сцену|сценой|сцене",
        "сцены|сцен|сценам|сцены|сценами|сценах",
    ),
    (
        "серия",
        Gender::Fem,
        "серия|серии|серии|серию|серией|серии",
        "серии|серий|сериям|серии|сериями|сериях",
    ),
    (
        "династия",
        Gender::Fem,
        "династия|династии|династии|династию|династией|династии",
        "династии|династий|династиям|династии|династиями|династиях",
    ),
    (
        "республика",
        Gender::Fem,
        "республика|республики|республике|республику|республикой|республике",
        "республики|республик|республикам|республики|республиками|республиках",
    ),
    (
        "империя",
        Gender::Fem,
        "империя|империи|империи|империю|империей|империи",
        "империи|империй|империям|империи|империями|империях",
    ),
    (
        "олимпиада",
        Gender::Fem,
        "олимпиада|олимпиады|олимпиаде|олимпиаду|олимпиадой|олимпиаде",
        "олимпиады|олимпиад|олимпиадам|олимпиады|олимпиадами|олимпиадах",
    ),
    (
        "дума",
        Gender::Fem,
        "дума|думы|думе|думу|думой|думе",
        "думы|дум|думам|думы|думами|думах",
    ),
    (
        "категория",
        Gender::Fem,
        "категория|категории|категории|категорию|категорией|категории",
        "категории|категорий|категориям|категории|категориями|категориях",
    ),
    (
        "группа",
        Gender::Fem,
        "группа|группы|группе|группу|группой|группе",
        "группы|групп|группам|группы|группами|группах",
    ),
    (
        "степень",
        Gender::Fem,
        "степень|степени|степени|степень|степенью|степени",
        "степени|степеней|степеням|степени|степенями|степенях",
    ),
    (
        "песнь",
        Gender::Fem,
        "песнь|песни|песни|песнь|песнью|песни",
        "песни|песней|песням|песни|песнями|песнях",
    ),
    (
        "картина",
        Gender::Fem,
        "картина|картины|картине|картину|картиной|картине",
        "картины|картин|картинам|картины|картинами|картинах",
    ),
    (
        "статья",
        Gender::Fem,
        "статья|статьи|статье|статью|статьёй/статьей|статье",
        "статьи|статей|статьям|статьи|статьями|статьях",
    ),
    (
        "конференция",
        Gender::Fem,
        "конференция|конференции|конференции|конференцию|конференцией|конференции",
        "конференции|конференций|конференциям|конференции|конференциями|конференциях",
    ),
    (
        "сессия",
        Gender::Fem,
        "сессия|сессии|сессии|сессию|сессией|сессии",
        "сессии|сессий|сессиям|сессии|сессиями|сессиях",
    ),
    (
        "армия",
        Gender::Fem,
        "армия|армии|армии|армию|армией|армии",
        "армии|армий|армиям|армии|армиями|армиях",
    ),
    (
        "действие",
        Gender::Neut,
        "действие|действия|действию|действие|действием|действии",
        "действия|действий|действиям|действия|действиями|действиях",
    ),
    (
        "явление",
        Gender::Neut,
        "явление|явления|явлению|явление|явлением|явлении",
        "явления|явлений|явлениям|явления|явлениями|явлениях",
    ),
    (
        "приложение",
        Gender::Neut,
        "приложение|приложения|приложению|приложение|приложением|приложении",
        "приложения|приложений|приложениям|приложения|приложениями|приложениях",
    ),
    (
        "письмо",
        Gender::Neut,
        "письмо|письма|письму|письмо|письмом|письме",
        "письма|писем|письмам|письма|письмами|письмах",
    ),
    (
        "место",
        Gender::Neut,
        "место|места|месту|место|местом|месте",
        "места|мест|местам|места|местами|местах",
    ),
];

/// Nouns a Roman numeral follows (`глава IV`, `том II`); other nouns of `NOUNS` take it before.
const NOUNS_BEFORE_ROMAN: &[&str] = &[
    "глава",
    "том",
    "часть",
    "книга",
    "раздел",
    "акт",
    "сцена",
    "действие",
    "явление",
    "картина",
    "серия",
    "сезон",
    "эпизод",
    "пункт",
    "параграф",
    "приложение",
    "письмо",
    "песнь",
    "статья",
    "отдел",
    "класс",
    "группа",
    "категория",
    "степень",
    "тур",
    "этап",
    "раунд",
];

#[derive(Debug, Clone, Copy, PartialEq)]
struct NounForm {
    lemma: &'static str,
    gender: Gender,
    case: Case,
    plural: bool,
}

/// Forms of a known noun matching `word`, most likely first (singular before plural,
/// nominative, genitive, prepositional, dative, instrumental, accusative).
fn noun_forms(word: &str) -> Vec<NounForm> {
    let w = word.to_lowercase();
    let mut out = Vec::new();
    const ORDER: [Case; 6] = [
        Case::Nom,
        Case::Gen,
        Case::Prep,
        Case::Dat,
        Case::Ins,
        Case::Acc,
    ];
    for (lemma, gender, sg, pl) in NOUNS {
        for (plural, table) in [(false, sg), (true, pl)] {
            let slots: Vec<&str> = table.split('|').collect();
            for case in ORDER {
                if slots
                    .get(case.index())
                    .is_some_and(|s| s.split('/').any(|v| v == w))
                {
                    out.push(NounForm {
                        lemma,
                        gender: *gender,
                        case,
                        plural,
                    });
                }
            }
        }
    }
    out
}

fn noun_word(lemma: &str, case: Case, plural: bool) -> Option<String> {
    let (_, _, sg, pl) = NOUNS.iter().find(|(l, ..)| *l == lemma)?;
    let table = if plural { pl } else { sg };
    let slot = table.split('|').nth(case.index())?;
    Some(slot.split('/').next()?.to_string())
}

/// Cases a preposition governs, most likely first.
fn preposition_cases(word: &str) -> &'static [Case] {
    match word {
        "в" | "во" | "на" | "о" | "об" | "обо" | "при" => &[Case::Prep, Case::Acc],
        "к" | "ко" | "по" => &[Case::Dat],
        "с" | "со" => &[Case::Gen, Case::Ins],
        "до" | "от" | "из" | "без" | "у" | "для" | "около" | "после" | "кроме" | "вокруг"
        | "возле" | "среди" | "против" | "вне" | "начала" | "конца" | "середины" | "начале"
        | "конце" | "середине" => &[Case::Gen],
        "за" | "под" | "над" | "перед" | "передо" | "между" => {
            &[Case::Ins, Case::Acc]
        }
        "через" | "про" | "сквозь" => &[Case::Acc],
        _ => &[],
    }
}

/// (case, form) an adjective ending can stand for (`мировой` → masculine nominative, feminine
/// genitive, ...), most likely first.
fn adjective_forms(word: &str) -> Vec<(Case, Form)> {
    let w = word.to_lowercase();
    if w.chars().count() < 4 || !w.chars().all(is_cyrillic) {
        return Vec::new();
    }
    let two: String = w
        .chars()
        .rev()
        .take(2)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    let three: String = w
        .chars()
        .rev()
        .take(3)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    let soft = |e: &str| {
        e.replace('ы', "и")
            .replace('о', "е")
            .replace('у', "ю")
            .replace('а', "я")
    };
    let mut out = Vec::new();
    for form in [
        Form::Sg(Gender::Masc),
        Form::Sg(Gender::Fem),
        Form::Sg(Gender::Neut),
        Form::Pl,
    ] {
        for case in CASES {
            let e = numerals::ordinal(5, case, form);
            let e = e.trim_start_matches("пят").to_string();
            let matches = |end: &str| {
                end == e
                    || end == soft(&e)
                    || (form == Form::Sg(Gender::Masc)
                        && matches!(case, Case::Nom | Case::Acc)
                        && end == "ой")
            };
            if (e.chars().count() == 3 && matches(&three))
                || (e.chars().count() == 2 && matches(&two))
            {
                out.push((case, form));
            }
        }
    }
    out
}

/// Case and gender of a name before a Roman numeral (`Петра I`, `Екатерины II`), from its
/// ending. Feminine names are told from masculine genitives (`Анна` / `Петра`) by a list.
fn name_form(name: &str, prep: &[Case]) -> (Case, Gender) {
    const FEMININE: &[&str] = &[
        "екатерина",
        "елизавета",
        "анна",
        "мария",
        "виктория",
        "изабелла",
        "маргарита",
        "жанна",
        "ирина",
        "ольга",
        "софия",
        "софья",
        "елена",
        "анастасия",
        "наталья",
        "наталия",
        "людмила",
        "евгения",
        "луиза",
        "кристина",
        "генриетта",
        "шарлотта",
        "тамара",
        "мэри",
        "элеонора",
        "бланка",
        "беатриса",
        "агата",
        "вильгельмина",
        "юлиана",
        "фредерика",
        "клеопатра",
        "нефертити",
        "хатшепсут",
        "александра",
        "евдокия",
        "марфа",
        "феодора",
    ];
    const MASCULINE_A: &[&str] = &[
        "никита",
        "илья",
        "фома",
        "кузьма",
        "лука",
        "савва",
        "иешуа",
        "аттила",
        "сулла",
    ];
    let w = name.to_lowercase();
    let chars: Vec<char> = w.chars().collect();
    let ends = |s: &str| w.ends_with(s);
    let stem_is_fem = |cut: usize, add: &[&str]| {
        let stem: String = chars[..chars.len().saturating_sub(cut)].iter().collect();
        add.iter()
            .any(|a| FEMININE.contains(&format!("{stem}{a}").as_str()))
    };
    let pick = |options: &[Case]| {
        *options
            .iter()
            .find(|c| prep.contains(c))
            .unwrap_or(&options[0])
    };
    if FEMININE.contains(&w.as_str()) {
        return (Case::Nom, Gender::Fem);
    }
    if MASCULINE_A.contains(&w.as_str()) {
        return (Case::Nom, Gender::Masc);
    }
    if ends("ой") || ends("ей") || ends("ою") {
        return (
            pick(&[Case::Ins, Case::Gen, Case::Dat, Case::Prep]),
            Gender::Fem,
        );
    }
    if ends("ом") || ends("ем") {
        return (Case::Ins, Gender::Masc);
    }
    if ends("ы") || ends("ии") {
        return (Case::Gen, Gender::Fem);
    }
    if ends("у") || ends("ю") {
        return if stem_is_fem(1, &["а", "я"]) {
            (Case::Acc, Gender::Fem)
        } else {
            (Case::Dat, Gender::Masc)
        };
    }
    if ends("е") {
        return if stem_is_fem(1, &["а", "я"]) || stem_is_fem(1, &["ия"]) {
            (pick(&[Case::Prep, Case::Dat]), Gender::Fem)
        } else {
            (Case::Prep, Gender::Masc)
        };
    }
    if ends("а") || ends("я") {
        return (Case::Gen, Gender::Masc);
    }
    (Case::Nom, Gender::Masc)
}

/// Units read after a number: forms for 1, 2–4, 5+ and gender.
fn unit(word: &str) -> Option<(&'static str, &'static str, &'static str, Gender)> {
    Some(match word {
        "%" => ("процент", "процента", "процентов", Gender::Masc),
        "‰" => ("промилле", "промилле", "промилле", Gender::Neut),
        "руб" | "р" | "₽" => ("рубль", "рубля", "рублей", Gender::Masc),
        "коп" => ("копейка", "копейки", "копеек", Gender::Fem),
        "$" => ("доллар", "доллара", "долларов", Gender::Masc),
        "€" => ("евро", "евро", "евро", Gender::Neut),
        "км" => ("километр", "километра", "километров", Gender::Masc),
        "см" => ("сантиметр", "сантиметра", "сантиметров", Gender::Masc),
        "мм" => ("миллиметр", "миллиметра", "миллиметров", Gender::Masc),
        "кг" => ("килограмм", "килограмма", "килограммов", Gender::Masc),
        "°" => ("градус", "градуса", "градусов", Gender::Masc),
        "тыс" => ("тысяча", "тысячи", "тысяч", Gender::Fem),
        "млн" => ("миллион", "миллиона", "миллионов", Gender::Masc),
        "млрд" => ("миллиард", "миллиарда", "миллиардов", Gender::Masc),
        "чел" => ("человек", "человека", "человек", Gender::Masc),
        "мин" => ("минута", "минуты", "минут", Gender::Fem),
        "сек" => ("секунда", "секунды", "секунд", Gender::Fem),
        _ => return None,
    })
}

/// Gender of a noun guessed from its form after a cardinal: `одна книга`, `два стола`, `две книги`.
fn counted_gender(word: &str, n: u64) -> Gender {
    let w = word.to_lowercase();
    match plural_index(n) {
        0 if w.ends_with('а') || w.ends_with('я') => Gender::Fem,
        0 if w.ends_with('о') || w.ends_with('е') || w.ends_with('ё') => Gender::Neut,
        1 if w.ends_with('ы') || w.ends_with('и') => Gender::Fem,
        _ => Gender::Masc,
    }
}

struct Ctx<'a> {
    toks: &'a [Tok],
}

impl Ctx<'_> {
    /// Index of the next non-space token after `i`.
    fn next(&self, i: usize) -> Option<usize> {
        (i + 1..self.toks.len()).find(|&k| self.toks[k].kind != Kind::Space)
    }
    fn prev(&self, i: usize) -> Option<usize> {
        (0..i).rev().find(|&k| self.toks[k].kind != Kind::Space)
    }
    fn word(&self, i: Option<usize>) -> Option<(usize, String)> {
        i.filter(|&k| self.toks[k].kind == Kind::Word)
            .map(|k| (k, self.toks[k].lower()))
    }
    fn punct_is(&self, i: Option<usize>, p: &[&str]) -> bool {
        i.is_some_and(|k| {
            self.toks[k].kind == Kind::Punct && p.contains(&self.toks[k].text.as_str())
        })
    }
}

/// Numerals read together: `XIX–XX`, `1941 и 1945`, `I, II`.
fn numeral_group(ctx: &Ctx, start: usize) -> Vec<usize> {
    let mut group = vec![start];
    let mut i = start;
    while let Some(sep) = ctx.next(i) {
        let t = &ctx.toks[sep];
        let joiner = (t.kind == Kind::Punct && ["-", "–", "—", ","].contains(&t.text.as_str()))
            || (t.kind == Kind::Word && ["и", "или"].contains(&t.lower().as_str()));
        if !joiner {
            break;
        }
        match ctx.next(sep) {
            Some(n)
                if ctx.toks[n].is_numeral()
                    && std::mem::discriminant(&ctx.toks[n].kind)
                        == std::mem::discriminant(&ctx.toks[start].kind)
                    && ctx.toks[i].suffix.is_none() =>
            {
                group.push(n);
                i = n;
            }
            _ => break,
        }
    }
    group
}

/// What a numeral group agrees with.
struct Agreement {
    case: Case,
    form: Form,
    /// The noun abbreviation after the group (`г.`, `вв.`) to read out, and the tokens it spans.
    noun_out: Option<(Vec<usize>, String)>,
}

fn pick_case(candidates: &[Case], prep: &[Case]) -> Case {
    prep.iter()
        .find(|c| candidates.contains(c))
        .or_else(|| candidates.first())
        .copied()
        .unwrap_or(Case::Nom)
}

/// `г.`, `гг.`, `в.`, `вв.` after a numeral: the noun it stands for and the tokens it spans.
fn noun_abbreviation(ctx: &Ctx, after: usize) -> Option<(&'static str, bool, Vec<usize>)> {
    let (k, w) = ctx.word(ctx.next(after))?;
    let dot = ctx.next(k).filter(|&d| ctx.punct_is(Some(d), &["."]))?;
    let (lemma, plural) = match w.as_str() {
        "г" => ("год", false),
        "гг" => ("год", true),
        "в" => ("век", false),
        "вв" => ("век", true),
        _ => return None,
    };
    Some((lemma, plural, vec![k, dot]))
}

/// Ordinal agreement of a group from the noun after it, the noun/name before it (Roman
/// numerals), or nothing.
fn ordinal_agreement(ctx: &Ctx, group: &[usize], roman: bool, value: u64) -> Option<Agreement> {
    let first = group[0];
    let last = *group.last()?;
    let prep_word = ctx
        .word(ctx.prev(first))
        .map(|(_, w)| w)
        .unwrap_or_default();
    let prep = preposition_cases(&prep_word);
    let list = group.len() > 1;
    let form_of = |gender: Gender, plural: bool| {
        if plural && !list {
            Form::Pl
        } else {
            Form::Sg(gender)
        }
    };

    if let Some((lemma, plural, span)) = noun_abbreviation(ctx, last) {
        // Without a preposition a date's year is genitive (`1 мая 1912 г.`), a range of years
        // nominative (`1941–1945 гг.`).
        let case = match prep.first() {
            Some(c) => *c,
            None if list && plural => Case::Nom,
            None => Case::Gen,
        };
        let plural = plural || list;
        let word = noun_word(lemma, case, plural)?;
        return Some(Agreement {
            case,
            form: form_of(Gender::Masc, plural),
            noun_out: Some((span, word)),
        });
    }

    let next = ctx.word(ctx.next(last));
    if let Some((k, w)) = &next {
        let forms = noun_forms(w);
        if let Some(nf) = choose_noun_form(&forms, prep) {
            if !roman && !arabic_is_ordinal(nf, value, list, !prep.is_empty()) {
                return None;
            }
            return Some(Agreement {
                case: nf.case,
                form: form_of(nf.gender, nf.plural),
                noun_out: None,
            });
        }
        // An adjective, then a noun: `II мировой войны`, `XX Олимпийских игр`.
        let adj = adjective_forms(w);
        if roman && !adj.is_empty() {
            let after_adj = ctx
                .word(ctx.next(*k))
                .map(|(_, w)| noun_forms(&w))
                .unwrap_or_default();
            if let Some(nf) = choose_noun_form(&after_adj, prep) {
                return Some(Agreement {
                    case: nf.case,
                    form: form_of(nf.gender, nf.plural),
                    noun_out: None,
                });
            }
            let (case, form) = adj
                .iter()
                .find(|(c, _)| prep.contains(c))
                .copied()
                .unwrap_or(adj[0]);
            let form = if list && form == Form::Pl {
                Form::Sg(Gender::Masc)
            } else {
                form
            };
            return Some(Agreement {
                case,
                form,
                noun_out: None,
            });
        }
        // A month after a day: `1 мая`, `до 9 мая`.
        if !roman
            && (1..=31).contains(&value)
            && group.len() == 1
            && MONTHS_GEN.contains(&w.as_str())
        {
            return Some(Agreement {
                case: pick_case(&[Case::Nom, Case::Gen, Case::Dat, Case::Ins], prep),
                form: Form::Sg(Gender::Neut),
                noun_out: None,
            });
        }
    }

    // `с 1941 по 1945 год`: the noun after the second year decides for the first one too.
    if let Some((k, w)) = &next
        && (w == "по" || w == "до")
        && let Some(other) = ctx.next(*k).filter(|&o| ctx.toks[o].is_numeral())
        && let Some((_, noun)) = ctx.word(ctx.next(other))
        && let Some(nf) = noun_forms(&noun)
            .into_iter()
            .find(|f| f.lemma == "год" || f.lemma == "век")
        && (roman || value >= 1000 || nf.lemma == "век")
    {
        return Some(Agreement {
            case: prep.first().copied().unwrap_or(Case::Nom),
            form: Form::Sg(nf.gender),
            noun_out: None,
        });
    }

    if roman {
        // A noun or a name before: `глава IV`, `в главе IV`, `Петра I`.
        if let Some((_, before)) = ctx.word(ctx.prev(first)) {
            let original = &ctx.toks[ctx.prev(first)?].text;
            let forms: Vec<NounForm> = noun_forms(&before)
                .into_iter()
                .filter(|f| NOUNS_BEFORE_ROMAN.contains(&f.lemma) && !f.plural)
                .collect();
            let before_prep = ctx
                .prev(first)
                .and_then(|p| ctx.word(ctx.prev(p)))
                .map(|(_, w)| preposition_cases(&w))
                .unwrap_or(&[]);
            if let Some(nf) = choose_noun_form(&forms, before_prep) {
                return Some(Agreement {
                    case: nf.case,
                    form: Form::Sg(nf.gender),
                    noun_out: None,
                });
            }
            let capitalized = original
                .chars()
                .next()
                .is_some_and(|c| c.is_uppercase() && is_cyrillic(c));
            if capitalized && original.chars().count() > 1 {
                let (case, gender) = name_form(original, before_prep);
                return Some(Agreement {
                    case,
                    form: Form::Sg(gender),
                    noun_out: None,
                });
            }
        }
        // Only a preposition: `в XIX и XX`.
        if !prep.is_empty() {
            return Some(Agreement {
                case: prep[0],
                form: Form::Sg(Gender::Masc),
                noun_out: None,
            });
        }
    }
    None
}

fn choose_noun_form(forms: &[NounForm], prep: &[Case]) -> Option<NounForm> {
    if forms.is_empty() {
        return None;
    }
    for c in prep {
        if let Some(f) = forms.iter().find(|f| f.case == *c) {
            return Some(*f);
        }
    }
    // Without a preposition the prepositional / dative ambiguity (`году`) goes to the
    // prepositional: `1912 году` comes from `в 1912 году` more often than not.
    Some(forms[0])
}

/// Whether Arabic digits before a known noun are an ordinal (`в 1912 году`, `5 класс`) rather
/// than a count (`три года`, `5 лет`): a count puts the noun in the form the number asks for.
fn arabic_is_ordinal(nf: NounForm, n: u64, list: bool, has_prep: bool) -> bool {
    if nf.lemma == "год" || nf.lemma == "век" {
        if nf.plural {
            // `1941–1945 годах`, `90-х годов` are years; `5 лет`, `3 века` counts.
            return list || (nf.case != Case::Gen && nf.case != Case::Nom) || n >= 1000;
        }
        return match nf.case {
            Case::Nom | Case::Acc => n >= 1000 || nf.lemma == "век" || has_prep && n >= 100,
            Case::Gen => n >= 1000 || plural_index(n) != 1,
            _ => true,
        };
    }
    let expected = match plural_index(n) {
        0 => (Case::Nom, false),
        1 => (Case::Gen, false),
        _ => (Case::Gen, true),
    };
    (nf.case, nf.plural) != expected
        && !(nf.case == Case::Acc && !nf.plural && plural_index(n) == 0)
}

fn read_numerals(toks: &mut [Tok]) {
    let mut i = 0;
    while i < toks.len() {
        if !toks[i].is_numeral() || toks[i].out.is_some() {
            i += 1;
            continue;
        }
        let group = {
            let ctx = Ctx { toks };
            numeral_group(&ctx, i)
        };
        let mut abbreviation: Option<(Vec<usize>, String)> = None;
        for (gi, &k) in group.iter().enumerate() {
            let ctx = Ctx { toks };
            let tok = &toks[k];
            let roman = matches!(tok.kind, Kind::Roman(_));
            let text = tok.text.clone();
            let suffix = tok.suffix.clone();
            // Decimal numbers
            if let Some((int, frac)) = text.split_once(',') {
                let int_v: u64 = int.parse().unwrap_or(0);
                let words = numerals::decimal(int_v, frac);
                if let Some((span, key)) = next_unit(&ctx, k)
                    && let Some((_, few, _, _)) = unit(&key)
                {
                    // A fraction takes the genitive singular: `три целых пять десятых процента`.
                    abbreviation = Some((span, few.to_string()));
                }
                toks[k].out = Some(words);
                continue;
            }
            let value = match tok.kind {
                Kind::Roman(v) => v,
                _ => match text.parse::<u64>() {
                    Ok(v) => v,
                    Err(_) => {
                        toks[k].out = Some(digits_one_by_one(&text));
                        continue;
                    }
                },
            };
            // Leading zeros (`007`): digit by digit.
            if !roman && text.len() > 1 && text.starts_with('0') {
                toks[k].out = Some(digits_one_by_one(&text));
                continue;
            }
            let agreement = ordinal_agreement(&ctx, &group, roman, value);
            let words = if let Some(sfx) = &suffix {
                let candidates = forms_for_suffix(sfx);
                let (case, form) = match &agreement {
                    Some(a) if candidates.contains(&(a.case, a.form)) => (a.case, a.form),
                    _ => {
                        let prep_word = ctx
                            .word(ctx.prev(group[0]))
                            .map(|(_, w)| w)
                            .unwrap_or_default();
                        let prep = preposition_cases(&prep_word);
                        candidates
                            .iter()
                            .find(|(c, _)| prep.contains(c))
                            .or_else(|| candidates.first())
                            .copied()
                            .unwrap_or((Case::Nom, Form::Sg(Gender::Masc)))
                    }
                };
                ordinal(value, case, form)
            } else if let Some(a) = &agreement {
                if gi == group.len() - 1
                    && let Some(n) = &a.noun_out
                {
                    abbreviation = Some(n.clone());
                }
                ordinal(value, a.case, a.form)
            } else if roman && suffix.is_none() && !text.chars().all(|c| "IVX".contains(c)) {
                // `CD`, `MC`, `XL` without anything that makes them numerals stay letters.
                text.clone()
            } else if let Some((span, word)) = next_unit(&ctx, k) {
                let (one, few, many, gender) = unit(&word).unwrap_or(("", "", "", Gender::Masc));
                abbreviation = Some((span, [one, few, many][plural_index(value)].to_string()));
                cardinal(value, gender)
            } else {
                let gender = ctx
                    .word(ctx.next(k))
                    .map(|(_, w)| counted_gender(&w, value))
                    .unwrap_or(Gender::Masc);
                cardinal(value, gender)
            };
            toks[k].out = Some(words);
        }
        // Separators of a range read as a pause.
        for w in group.windows(2) {
            for t in toks.iter_mut().take(w[1]).skip(w[0] + 1) {
                if t.kind == Kind::Punct && ["-", "–", "—"].contains(&t.text.as_str()) {
                    t.out = Some(" – ".to_string());
                }
            }
        }
        if let Some((span, word)) = abbreviation
            && let Some((&first, rest)) = span.split_first()
        {
            toks[first].out = Some(word);
            for &k in rest {
                toks[k].out = Some(String::new());
            }
        }
        i = *group.last().unwrap_or(&i) + 1;
    }
}

/// A unit after the numeral at `k` (`%`, `км`, `руб.`): the tokens it spans and its key.
fn next_unit(ctx: &Ctx, k: usize) -> Option<(Vec<usize>, String)> {
    let n = ctx.next(k)?;
    let t = &ctx.toks[n];
    let key = t.lower();
    unit(&key)?;
    let mut span = vec![n];
    if t.kind == Kind::Word
        && let Some(d) = ctx.next(n).filter(|&d| ctx.punct_is(Some(d), &["."]))
        && d == n + 1
    {
        span.push(d);
    }
    Some((span, key))
}

fn digits_one_by_one(text: &str) -> String {
    text.chars()
        .filter_map(|c| c.to_digit(10))
        .map(|d| cardinal(d as u64, Gender::Masc))
        .collect::<Vec<_>>()
        .join(" ")
}

/// Marks Roman numerals among the words and attaches written endings (`5-го`, `XX-й`).
fn classify(toks: &mut Vec<Tok>) {
    // Roman numerals: Latin letters only; Cyrillic Х/І/С/М count when mixed with Latin ones, or
    // alone before a noun of `NOUNS` (`ХIХ век` typed with a Cyrillic Х, `ХХ веке`).
    for i in 0..toks.len() {
        if toks[i].kind != Kind::Word {
            continue;
        }
        let text = toks[i].text.clone();
        let latin = text.chars().any(|c| "IVXLCDM".contains(c));
        let mapped: String = text
            .chars()
            .map(|c| match c {
                'Х' => 'X',
                'І' => 'I',
                'С' => 'C',
                'М' => 'M',
                c => c,
            })
            .collect();
        let Some(value) = roman_value(&mapped) else {
            continue;
        };
        let cyrillic_only = !latin;
        if cyrillic_only {
            let ctx = Ctx { toks };
            let before_noun = ctx
                .word(ctx.next(i))
                .is_some_and(|(_, w)| noun_forms(&w).iter().any(|f| f.lemma == "век"));
            if !before_noun || !text.chars().all(|c| matches!(c, 'Х' | 'І')) {
                continue;
            }
        }
        toks[i].kind = Kind::Roman(value);
    }
    // Written endings: numeral, `-`, short Cyrillic ending.
    let mut i = 0;
    while i + 2 < toks.len() {
        if toks[i].is_numeral()
            && toks[i + 1].kind == Kind::Punct
            && toks[i + 1].text == "-"
            && toks[i + 2].kind == Kind::Word
            && toks[i + 2].text.chars().count() <= 4
            && toks[i + 2].text.chars().all(is_cyrillic)
            && !forms_for_suffix(&toks[i + 2].text).is_empty()
        {
            toks[i].suffix = Some(toks[i + 2].lower());
            toks.drain(i + 1..i + 3);
        }
        i += 1;
    }
}

fn abbreviations() -> &'static [(Regex, &'static str)] {
    static TABLE: OnceLock<Vec<(Regex, &'static str)>> = OnceLock::new();
    TABLE.get_or_init(|| {
        [
            (r"(?i)\bт\.\s?е\.", "то есть"),
            (r"(?i)\bт\.\s?д\.", "так далее"),
            (r"(?i)\bт\.\s?п\.", "тому подобное"),
            (r"(?i)\bт\.\s?к\.", "так как"),
            (r"(?i)\bт\.\s?н\.", "так называемый"),
            (r"(?i)\bи\s+др\.", "и другие"),
            (r"(?i)\bи\s+пр\.", "и прочее"),
            (r"(?i)\bсм\.(\s)", "смотри$1"),
            (r"(?i)\bср\.(\s)", "сравни$1"),
            (r"(?i)\bнапр\.", "например"),
            (r"\bг-н\b", "господин"),
            (r"\bг-жа\b", "госпожа"),
            (r"\bим\.(\s)", "имени$1"),
            (r"\bул\.(\s)", "улица$1"),
            (r"\bстр\.(\s)", "страница$1"),
            (r"\bрис\.(\s)", "рисунок$1"),
            (r"\bпроф\.(\s)", "профессор$1"),
            (r"\bакад\.(\s)", "академик$1"),
            (r"\bтов\.(\s)", "товарищ$1"),
            (r"№\s*", "номер "),
            (r"§\s*", "параграф "),
            (r"\s&\s", " и "),
            (r"\s*\+\s*(\d)", " плюс $1"),
        ]
        .into_iter()
        .filter_map(|(re, to)| Regex::new(re).ok().map(|re| (re, to)))
        .collect()
    })
}

/// Text with numerals, units and common abbreviations written out in Russian words.
pub fn normalize(text: &str) -> String {
    let mut text = text.replace(['\u{a0}', '\u{202f}', '\u{2009}'], " ");
    for (re, to) in abbreviations() {
        text = re.replace_all(&text, *to).into_owned();
    }
    // `+` marks stress for the voice, `^` is markup of its text format: neither may come from
    // the book.
    let text = text.replace(['+', '^'], " ");
    // Units written before the number: `$5`, `€10`.
    static PREFIX_UNIT: OnceLock<Regex> = OnceLock::new();
    let prefix = PREFIX_UNIT.get_or_init(|| Regex::new(r"([$€₽])\s?(\d+)").expect("regex"));
    let text = prefix.replace_all(&text, "$2 $1").into_owned();

    let mut toks = merge_numbers(tokenize(&text));
    classify(&mut toks);
    read_numerals(&mut toks);
    let mut out = String::with_capacity(text.len() * 2);
    // Words of a numeral never glue to letters around them (`5км`, `2плюс`).
    let mut glue_guard = false;
    for t in &toks {
        let piece = t.out.as_deref().unwrap_or(&t.text);
        let starts_with_letter = piece.chars().next().is_some_and(is_letter);
        if (glue_guard || t.out.is_some())
            && starts_with_letter
            && out.chars().last().is_some_and(is_letter)
        {
            out.push(' ');
        }
        out.push_str(piece);
        if !piece.is_empty() {
            glue_guard = t.out.is_some();
        }
    }
    static SPACES: OnceLock<Regex> = OnceLock::new();
    let spaces = SPACES.get_or_init(|| Regex::new(r"[ \t]{2,}").expect("regex"));
    spaces.replace_all(&out, " ").trim().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn n(s: &str) -> String {
        normalize(s)
    }

    #[test]
    fn years_and_centuries() {
        assert_eq!(
            n("В 1912 году замок опустел."),
            "В тысяча девятьсот двенадцатом году замок опустел."
        );
        assert_eq!(
            n("с 1941 по 1945 год"),
            "с тысяча девятьсот сорок первого по тысяча девятьсот сорок пятый год"
        );
        assert_eq!(
            n("в 1941–1945 годах"),
            "в тысяча девятьсот сорок первом – тысяча девятьсот сорок пятом годах"
        );
        assert_eq!(n("в 1990-х годах"), "в тысяча девятьсот девяностых годах");
        assert_eq!(
            n("1 мая 1912 г. он уехал"),
            "первое мая тысяча девятьсот двенадцатого года он уехал"
        );
        assert_eq!(
            n("в 1912 г. он уехал"),
            "в тысяча девятьсот двенадцатом году он уехал"
        );
        assert_eq!(n("прошло 5 лет"), "прошло пять лет");
        assert_eq!(n("ему 3 года"), "ему три года");
        assert_eq!(n("в 19 веке"), "в девятнадцатом веке");
    }

    #[test]
    fn roman_numerals() {
        assert_eq!(n("в XIX веке"), "в девятнадцатом веке");
        assert_eq!(n("XX век"), "двадцатый век");
        assert_eq!(n("к концу XVIII века"), "к концу восемнадцатого века");
        assert_eq!(n("в XIX–XX веках"), "в девятнадцатом – двадцатом веках");
        assert_eq!(n("XIX и XX веков"), "девятнадцатого и двадцатого веков");
        assert_eq!(n("Глава IV"), "Глава четвёртая");
        assert_eq!(n("в главе IV"), "в главе четвёртой");
        assert_eq!(n("Том II"), "Том второй");
        assert_eq!(n("Пётр I основал город"), "Пётр первый основал город");
        assert_eq!(n("при Петре I"), "при Петре первом");
        assert_eq!(n("указ Петра I"), "указ Петра первого");
        assert_eq!(n("Екатерина II"), "Екатерина вторая");
        assert_eq!(n("при Екатерине II"), "при Екатерине второй");
        assert_eq!(n("Людовик XIV"), "Людовик четырнадцатый");
        assert_eq!(n("после II мировой войны"), "после второй мировой войны");
        assert_eq!(n("XX съезд партии"), "двадцатый съезд партии");
        assert_eq!(n("в XX-м веке"), "в двадцатом веке");
        assert_eq!(n("ХIХ век"), "девятнадцатый век");
        assert_eq!(n("IV"), "четыре");
    }

    #[test]
    fn cardinals_units_and_more() {
        assert_eq!(n("оставив 300 рублей"), "оставив триста рублей");
        assert_eq!(n("1 книга и 2 книги"), "одна книга и две книги");
        assert_eq!(n("на 5 % больше"), "на пять процентов больше");
        assert_eq!(n("21 км"), "двадцать один километр");
        assert_eq!(n("3,5 кг"), "три целых пять десятых килограмма");
        assert_eq!(n("в 10:30"), "в десять тридцать");
        assert_eq!(n("1 000 000 человек"), "миллион человек");
        assert_eq!(n("5-й дом"), "пятый дом");
        assert_eq!(n("на 2-м этаже"), "на втором этаже");
        assert_eq!(n("до 9 мая"), "до девятого мая");
        assert_eq!(n("т.е. так"), "то есть так");
        assert_eq!(n("№ 5"), "номер пять");
        assert_eq!(n("5 класс"), "пятый класс");
        assert_eq!(n("C++ и 2+2"), "C и два плюс два");
    }
}
