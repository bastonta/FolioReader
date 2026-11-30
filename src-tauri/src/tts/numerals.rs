//! Russian numerals as words: cardinals (nominative) and ordinals in any case, gender and
//! number. Used by `normalize` to read digits and Roman numerals aloud.

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Case {
    Nom,
    Gen,
    Dat,
    Acc,
    Ins,
    Prep,
}

pub const CASES: [Case; 6] = [
    Case::Nom,
    Case::Gen,
    Case::Dat,
    Case::Acc,
    Case::Ins,
    Case::Prep,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Gender {
    Masc,
    Fem,
    Neut,
}

/// Grammatical form an ordinal agrees with: a gender in the singular, or the plural.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Form {
    Sg(Gender),
    Pl,
}

impl Case {
    pub fn index(self) -> usize {
        CASES.iter().position(|c| *c == self).unwrap_or(0)
    }
}

/// Stem type of an ordinal: `пятый` (hard), `второй` (stressed ending), `третий`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Stem {
    Hard,
    Stressed,
    Third,
}

/// Ending of an ordinal with a stem of `stem` in `case` and `form` (inanimate accusative).
fn ending(stem: Stem, case: Case, form: Form) -> &'static str {
    use Case::*;
    let i = case.index();
    match stem {
        Stem::Third => match form {
            Form::Sg(Gender::Masc) => ["ий", "ьего", "ьему", "ий", "ьим", "ьем"][i],
            Form::Sg(Gender::Neut) => ["ье", "ьего", "ьему", "ье", "ьим", "ьем"][i],
            Form::Sg(Gender::Fem) => ["ья", "ьей", "ьей", "ью", "ьей", "ьей"][i],
            Form::Pl => ["ьи", "ьих", "ьим", "ьи", "ьими", "ьих"][i],
        },
        _ => match (form, case) {
            (Form::Sg(Gender::Masc), Nom | Acc) => {
                if stem == Stem::Stressed {
                    "ой"
                } else {
                    "ый"
                }
            }
            (Form::Sg(Gender::Masc) | Form::Sg(Gender::Neut), Gen) => "ого",
            (Form::Sg(Gender::Masc) | Form::Sg(Gender::Neut), Dat) => "ому",
            (Form::Sg(Gender::Masc) | Form::Sg(Gender::Neut), Ins) => "ым",
            (Form::Sg(Gender::Masc) | Form::Sg(Gender::Neut), Prep) => "ом",
            (Form::Sg(Gender::Neut), Nom | Acc) => "ое",
            (Form::Sg(Gender::Fem), Nom) => "ая",
            (Form::Sg(Gender::Fem), Acc) => "ую",
            (Form::Sg(Gender::Fem), _) => "ой",
            (Form::Pl, Nom | Acc) => "ые",
            (Form::Pl, Gen | Prep) => "ых",
            (Form::Pl, Dat) => "ым",
            (Form::Pl, Ins) => "ыми",
        },
    }
}

/// Every (case, form) whose ending for a hard stem is `suffix` or ends with it: the forms a
/// written ending like `5-го`, `XX-м` or `1990-х` can stand for. `й` is the masculine nominative.
pub fn forms_for_suffix(suffix: &str) -> Vec<(Case, Form)> {
    let suffix = suffix.to_lowercase();
    let mut out = Vec::new();
    let forms = [
        Form::Sg(Gender::Masc),
        Form::Sg(Gender::Fem),
        Form::Sg(Gender::Neut),
        Form::Pl,
    ];
    for form in forms {
        for case in CASES {
            let hard = ending(Stem::Hard, case, form);
            let stressed = ending(Stem::Stressed, case, form);
            let third = ending(Stem::Third, case, form);
            if [hard, stressed, third].iter().any(|e| e.ends_with(&suffix))
                && !out.contains(&(case, form))
            {
                out.push((case, form));
            }
        }
    }
    out
}

const UNITS: [&str; 10] = [
    "ноль",
    "один",
    "два",
    "три",
    "четыре",
    "пять",
    "шесть",
    "семь",
    "восемь",
    "девять",
];
const TEENS: [&str; 10] = [
    "десять",
    "одиннадцать",
    "двенадцать",
    "тринадцать",
    "четырнадцать",
    "пятнадцать",
    "шестнадцать",
    "семнадцать",
    "восемнадцать",
    "девятнадцать",
];
const TENS: [&str; 10] = [
    "",
    "",
    "двадцать",
    "тридцать",
    "сорок",
    "пятьдесят",
    "шестьдесят",
    "семьдесят",
    "восемьдесят",
    "девяносто",
];
const HUNDREDS: [&str; 10] = [
    "",
    "сто",
    "двести",
    "триста",
    "четыреста",
    "пятьсот",
    "шестьсот",
    "семьсот",
    "восемьсот",
    "девятьсот",
];
/// Scale words with their forms for 1, 2–4 and 5+, and gender.
const SCALES: [(&str, &str, &str, Gender); 4] = [
    ("тысяча", "тысячи", "тысяч", Gender::Fem),
    ("миллион", "миллиона", "миллионов", Gender::Masc),
    ("миллиард", "миллиарда", "миллиардов", Gender::Masc),
    ("триллион", "триллиона", "триллионов", Gender::Masc),
];

/// Which of the three forms a noun takes after `n`: 1 → 0 (`одна книга`), 2–4 → 1 (`две
/// книги`), else 2 (`пять книг`).
pub fn plural_index(n: u64) -> usize {
    let (d, h) = (n % 10, n % 100);
    if (11..=14).contains(&h) {
        2
    } else if d == 1 {
        0
    } else if (2..=4).contains(&d) {
        1
    } else {
        2
    }
}

fn below_thousand(n: u64, gender: Gender, out: &mut Vec<String>) {
    let (h, rest) = (n / 100, n % 100);
    if h > 0 {
        out.push(HUNDREDS[h as usize].to_string());
    }
    if rest >= 20 {
        out.push(TENS[(rest / 10) as usize].to_string());
        if rest % 10 > 0 {
            out.push(unit(rest % 10, gender).to_string());
        }
    } else if rest >= 10 {
        out.push(TEENS[(rest - 10) as usize].to_string());
    } else if rest > 0 {
        out.push(unit(rest, gender).to_string());
    }
}

fn unit(d: u64, gender: Gender) -> &'static str {
    match (d, gender) {
        (1, Gender::Fem) => "одна",
        (1, Gender::Neut) => "одно",
        (2, Gender::Fem) => "две",
        _ => UNITS[d as usize],
    }
}

/// Cardinal in the nominative; `gender` is that of the counted noun (`одна`, `одно`, `две`).
pub fn cardinal(n: u64, gender: Gender) -> String {
    if n == 0 {
        return UNITS[0].to_string();
    }
    let mut groups = Vec::new();
    let mut rest = n;
    while rest > 0 {
        groups.push(rest % 1000);
        rest /= 1000;
    }
    let mut words = Vec::new();
    for (i, g) in groups.iter().enumerate().rev() {
        if *g == 0 {
            continue;
        }
        if i == 0 {
            below_thousand(*g, gender, &mut words);
        } else if let Some((one, few, many, scale_gender)) = SCALES.get(i - 1) {
            // `тысяча`, not `одна тысяча`, for exactly one thousand at the head of the number.
            if !(*g == 1 && words.is_empty()) {
                below_thousand(*g, *scale_gender, &mut words);
            }
            words.push([*one, *few, *many][plural_index(*g)].to_string());
        } else {
            // Beyond trillions: read digit by digit.
            return n
                .to_string()
                .chars()
                .map(|c| UNITS[c.to_digit(10).unwrap_or(0) as usize])
                .collect::<Vec<_>>()
                .join(" ");
        }
    }
    words.join(" ")
}

/// Ordinal stems of 1–19, of the tens and of the hundreds.
fn small_ordinal(n: u64) -> (&'static str, Stem) {
    match n {
        1 => ("перв", Stem::Hard),
        2 => ("втор", Stem::Stressed),
        3 => ("трет", Stem::Third),
        4 => ("четвёрт", Stem::Hard),
        5 => ("пят", Stem::Hard),
        6 => ("шест", Stem::Stressed),
        7 => ("седьм", Stem::Stressed),
        8 => ("восьм", Stem::Stressed),
        9 => ("девят", Stem::Hard),
        10 => ("десят", Stem::Hard),
        11 => ("одиннадцат", Stem::Hard),
        12 => ("двенадцат", Stem::Hard),
        13 => ("тринадцат", Stem::Hard),
        14 => ("четырнадцат", Stem::Hard),
        15 => ("пятнадцат", Stem::Hard),
        16 => ("шестнадцат", Stem::Hard),
        17 => ("семнадцат", Stem::Hard),
        18 => ("восемнадцат", Stem::Hard),
        19 => ("девятнадцат", Stem::Hard),
        20 => ("двадцат", Stem::Hard),
        30 => ("тридцат", Stem::Hard),
        40 => ("сороков", Stem::Stressed),
        50 => ("пятидесят", Stem::Hard),
        60 => ("шестидесят", Stem::Hard),
        70 => ("семидесят", Stem::Hard),
        80 => ("восьмидесят", Stem::Hard),
        90 => ("девяност", Stem::Hard),
        100 => ("сот", Stem::Hard),
        200 => ("двухсот", Stem::Hard),
        300 => ("трёхсот", Stem::Hard),
        400 => ("четырёхсот", Stem::Hard),
        500 => ("пятисот", Stem::Hard),
        600 => ("шестисот", Stem::Hard),
        700 => ("семисот", Stem::Hard),
        800 => ("восьмисот", Stem::Hard),
        900 => ("девятисот", Stem::Hard),
        _ => ("", Stem::Hard),
    }
}

/// Genitive combining form of 1–999 in compounds like `двухтысячный`, `пятисотмиллионный`.
fn genitive_prefix(n: u64) -> String {
    const UNITS_GEN: [&str; 10] = [
        "",
        "одно",
        "двух",
        "трёх",
        "четырёх",
        "пяти",
        "шести",
        "семи",
        "восьми",
        "девяти",
    ];
    const TEENS_GEN: [&str; 10] = [
        "десяти",
        "одиннадцати",
        "двенадцати",
        "тринадцати",
        "четырнадцати",
        "пятнадцати",
        "шестнадцати",
        "семнадцати",
        "восемнадцати",
        "девятнадцати",
    ];
    const TENS_GEN: [&str; 10] = [
        "",
        "",
        "двадцати",
        "тридцати",
        "сорока",
        "пятидесяти",
        "шестидесяти",
        "семидесяти",
        "восьмидесяти",
        "девяноста",
    ];
    const HUNDREDS_GEN: [&str; 10] = [
        "",
        "сто",
        "двухсот",
        "трёхсот",
        "четырёхсот",
        "пятисот",
        "шестисот",
        "семисот",
        "восьмисот",
        "девятисот",
    ];
    if n == 1 {
        return String::new();
    }
    let (h, rest) = (n / 100, n % 100);
    let mut s = HUNDREDS_GEN[h as usize].to_string();
    if rest >= 20 {
        s.push_str(TENS_GEN[(rest / 10) as usize]);
        s.push_str(UNITS_GEN[(rest % 10) as usize]);
    } else if rest >= 10 {
        s.push_str(TEENS_GEN[(rest - 10) as usize]);
    } else {
        s.push_str(UNITS_GEN[rest as usize]);
    }
    s
}

/// Ordinal of `n` in `case` and `form`: `тысяча девятьсот двенадцатом`, `двухтысячного`,
/// `третьей`. Only the last word changes, as in Russian.
pub fn ordinal(n: u64, case: Case, form: Form) -> String {
    if n == 0 {
        return format!("нулев{}", ending(Stem::Stressed, case, form));
    }
    let low = n % 1000;
    if low != 0 {
        let mut words = Vec::new();
        if n >= 1000 {
            words.push(cardinal(n - low, Gender::Masc));
        }
        let (h, rest) = (low / 100, low % 100);
        let last = if rest == 0 {
            h * 100
        } else {
            if h > 0 {
                words.push(HUNDREDS[h as usize].to_string());
            }
            if rest >= 20 && rest % 10 != 0 {
                words.push(TENS[(rest / 10) as usize].to_string());
                rest % 10
            } else {
                rest
            }
        };
        let (stem, kind) = small_ordinal(last);
        words.push(format!("{stem}{}", ending(kind, case, form)));
        return words.join(" ");
    }
    // A round number of thousands, millions, ...: `двухтысячный`, `тысяча трёхсотмиллионный`.
    let mut scale = 0;
    let mut rest = n;
    while rest.is_multiple_of(1000) {
        rest /= 1000;
        scale += 1;
    }
    let group = rest % 1000;
    let higher = rest - group;
    let stem = match scale {
        1 => "тысячн",
        2 => "миллионн",
        3 => "миллиардн",
        _ => "триллионн",
    };
    let mut words = Vec::new();
    if higher > 0 {
        words.push(cardinal(higher * 1000u64.pow(scale), Gender::Masc));
    }
    words.push(format!(
        "{}{stem}{}",
        genitive_prefix(group),
        ending(Stem::Hard, case, form)
    ));
    words.join(" ")
}

/// Value of a Roman numeral (I–MMMCMXCIX) written the canonical way; `None` otherwise.
pub fn roman_value(s: &str) -> Option<u64> {
    if s.is_empty() || s.len() > 15 {
        return None;
    }
    let val = |c: char| match c {
        'I' => Some(1),
        'V' => Some(5),
        'X' => Some(10),
        'L' => Some(50),
        'C' => Some(100),
        'D' => Some(500),
        'M' => Some(1000),
        _ => None,
    };
    let digits: Option<Vec<u64>> = s.chars().map(val).collect();
    let digits = digits?;
    let mut total = 0i64;
    for (i, d) in digits.iter().enumerate() {
        match digits.get(i + 1) {
            Some(next) if next > d => total -= *d as i64,
            _ => total += *d as i64,
        }
    }
    // Only the canonical spelling (rejects IIII, VX, IC, ...).
    let total = u64::try_from(total).ok()?;
    (total > 0 && total < 4000 && to_roman(total) == s).then_some(total)
}

fn to_roman(mut n: u64) -> String {
    const TABLE: [(u64, &str); 13] = [
        (1000, "M"),
        (900, "CM"),
        (500, "D"),
        (400, "CD"),
        (100, "C"),
        (90, "XC"),
        (50, "L"),
        (40, "XL"),
        (10, "X"),
        (9, "IX"),
        (5, "V"),
        (4, "IV"),
        (1, "I"),
    ];
    let mut s = String::new();
    for (v, r) in TABLE {
        while n >= v {
            s.push_str(r);
            n -= v;
        }
    }
    s
}

/// `пять целых двадцать пять сотых` for `5,25` (`int_part`, `frac_digits` as written).
pub fn decimal(int_part: u64, frac_digits: &str) -> String {
    let whole = format!(
        "{} {}",
        cardinal(int_part, Gender::Fem),
        if plural_index(int_part) == 0 {
            "целая"
        } else {
            "целых"
        }
    );
    let frac: u64 = frac_digits.parse().unwrap_or(0);
    let (one, many) = match frac_digits.len() {
        1 => ("десятая", "десятых"),
        2 => ("сотая", "сотых"),
        3 => ("тысячная", "тысячных"),
        4 => ("десятитысячная", "десятитысячных"),
        _ => {
            // Long fractions: digit by digit after "запятая".
            let digits: Vec<&str> = frac_digits
                .chars()
                .map(|c| UNITS[c.to_digit(10).unwrap_or(0) as usize])
                .collect();
            return format!(
                "{} запятая {}",
                cardinal(int_part, Gender::Masc),
                digits.join(" ")
            );
        }
    };
    let denominator = if plural_index(frac) == 0 { one } else { many };
    format!("{whole} {} {denominator}", cardinal(frac, Gender::Fem))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cardinals() {
        assert_eq!(cardinal(0, Gender::Masc), "ноль");
        assert_eq!(cardinal(1, Gender::Fem), "одна");
        assert_eq!(cardinal(21, Gender::Neut), "двадцать одно");
        assert_eq!(cardinal(300, Gender::Masc), "триста");
        assert_eq!(cardinal(1000, Gender::Masc), "тысяча");
        assert_eq!(cardinal(1912, Gender::Masc), "тысяча девятьсот двенадцать");
        assert_eq!(cardinal(2022, Gender::Fem), "две тысячи двадцать две");
        assert_eq!(cardinal(21_000, Gender::Masc), "двадцать одна тысяча");
        assert_eq!(cardinal(5_000_000, Gender::Masc), "пять миллионов");
        assert_eq!(cardinal(1_002_003, Gender::Masc), "миллион две тысячи три");
    }

    #[test]
    fn ordinals() {
        use Case::*;
        let m = Form::Sg(Gender::Masc);
        let f = Form::Sg(Gender::Fem);
        let n = Form::Sg(Gender::Neut);
        assert_eq!(ordinal(1, Nom, m), "первый");
        assert_eq!(ordinal(2, Nom, m), "второй");
        assert_eq!(ordinal(2, Nom, f), "вторая");
        assert_eq!(ordinal(3, Gen, f), "третьей");
        assert_eq!(ordinal(3, Nom, m), "третий");
        assert_eq!(ordinal(19, Prep, m), "девятнадцатом");
        assert_eq!(ordinal(40, Nom, m), "сороковой");
        assert_eq!(ordinal(1912, Prep, m), "тысяча девятьсот двенадцатом");
        assert_eq!(ordinal(1941, Gen, m), "тысяча девятьсот сорок первого");
        assert_eq!(ordinal(1990, Prep, Form::Pl), "тысяча девятьсот девяностых");
        assert_eq!(ordinal(2000, Prep, m), "двухтысячном");
        assert_eq!(ordinal(2012, Nom, m), "две тысячи двенадцатый");
        assert_eq!(ordinal(1000, Nom, m), "тысячный");
        assert_eq!(ordinal(1900, Gen, m), "тысяча девятисотого");
        assert_eq!(ordinal(100, Nom, n), "сотое");
        assert_eq!(ordinal(21, Ins, f), "двадцать первой");
        assert_eq!(ordinal(3_000_000, Nom, m), "трёхмиллионный");
    }

    #[test]
    fn suffix_forms() {
        assert_eq!(
            forms_for_suffix("й")[0],
            (Case::Nom, Form::Sg(Gender::Masc))
        );
        assert!(forms_for_suffix("го").contains(&(Case::Gen, Form::Sg(Gender::Masc))));
        assert!(forms_for_suffix("х").contains(&(Case::Prep, Form::Pl)));
        assert!(forms_for_suffix("я").contains(&(Case::Nom, Form::Sg(Gender::Fem))));
        assert!(forms_for_suffix("ю").contains(&(Case::Acc, Form::Sg(Gender::Fem))));
        assert!(forms_for_suffix("zz").is_empty());
    }

    #[test]
    fn romans() {
        assert_eq!(roman_value("XIX"), Some(19));
        assert_eq!(roman_value("MCMXII"), Some(1912));
        assert_eq!(roman_value("IV"), Some(4));
        assert_eq!(roman_value("IIII"), None);
        assert_eq!(roman_value("VX"), None);
        assert_eq!(roman_value("ABC"), None);
    }

    #[test]
    fn decimals() {
        assert_eq!(decimal(3, "5"), "три целых пять десятых");
        assert_eq!(decimal(1, "25"), "одна целая двадцать пять сотых");
        assert_eq!(decimal(0, "01"), "ноль целых одна сотая");
    }
}
