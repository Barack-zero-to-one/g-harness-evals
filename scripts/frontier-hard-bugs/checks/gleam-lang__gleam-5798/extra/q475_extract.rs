use super::*;

const SRC_HEADER: &str = "
fn try(result: Result(a, e), next: fn(a) -> Result(b, e)) -> Result(b, e) {
  case result {
    Ok(value) -> next(value)
    Error(error) -> Error(error)
  }
}
";

fn extract(src: &str, range: RangeSelector) -> String {
    let project = TestProject::for_source(src);
    apply_code_action(
        EXTRACT_FUNCTION,
        &project,
        Origin::Src,
        LSP_TEST_ROOT_PACKAGE_NAME,
        range,
    )
    .0
}

fn main_body(code: &str) -> &str {
    let start = code.find("pub fn main").expect("main still exists");
    let rest = &code[start..];
    let end = rest.find("\n}\n").expect("end of main");
    &rest[..end]
}

fn other_code(code: &str) -> String {
    let body = main_body(code);
    code.replacen(body, "", 1)
}

#[test]
fn q475_issue_case_keeps_outer_uses_when_extracting_trailing_statements() {
    let src = format!(
        "{SRC_HEADER}
pub fn main(target: String, user: Int) -> Result(Int, Nil) {{
  use priv <- try(Ok(1))
  use _ <- try(Ok(priv))

  // replace the placeholder
  let toml_path = target <> \"/gleam.toml\"
  use contents <- try(Ok(toml_path))
  let replaced = contents <> \"!\"
  Ok(user + priv_len(replaced))
}}

fn priv_len(s: String) -> Int {{
  case s {{
    \"\" -> 0
    _ -> 1
  }}
}}
"
    );
    let out = extract(
        &src,
        find_position_of("  let toml_path").select_until(find_position_of("replaced))").under_last_char().with_char_offset(1)),
    );
    let body = main_body(&out);
    assert!(body.contains("use priv <- try(Ok(1))"), "first use was extracted:\n{out}");
    assert!(body.contains("use _ <- try(Ok(priv))"), "second use was extracted:\n{out}");
    assert!(!body.contains("let toml_path"), "selection not extracted:\n{out}");
    assert!(!body.contains("use contents <-"), "selection not extracted:\n{out}");
    assert!(body.contains("// replace the placeholder"), "comment before the selection moved:\n{out}");
    let rest = other_code(&out);
    assert!(rest.contains("let toml_path = target <> \"/gleam.toml\""), "{out}");
    assert!(rest.contains("use contents <- try(Ok(toml_path))"), "{out}");
    assert!(rest.contains("let replaced = contents <> \"!\""), "{out}");
}

#[test]
fn q475_selection_from_comment_inside_use_extracts_only_covered_statements() {
    let src = "
pub fn main() {
  use wobble <- result_map(Ok(1))
  // log the first two
  echo wobble as \"one\"
  echo wobble as \"two\"
  echo wobble as \"three\"
}

fn result_map(r: Result(a, e), f: fn(a) -> b) -> Result(b, e) {
  case r {
    Ok(x) -> Ok(f(x))
    Error(e) -> Error(e)
  }
}
";
    let out = extract(
        src,
        find_position_of("// log").select_until(find_position_of("two\"").under_last_char()),
    );
    let body = main_body(&out);
    assert!(body.contains("use wobble <- result_map(Ok(1))"), "{out}");
    assert!(body.contains("echo wobble as \"three\""), "{out}");
    assert!(!body.contains("echo wobble as \"one\""), "{out}");
    assert!(!body.contains("echo wobble as \"two\""), "{out}");
    let rest = other_code(&out);
    assert!(rest.contains("echo wobble as \"one\""), "{out}");
    assert!(rest.contains("echo wobble as \"two\""), "{out}");
    assert!(!rest.contains("\"three\""), "{out}");
}

#[test]
fn q475_first_statement_inside_nested_use_keeps_both_uses_and_neighbours() {
    let src = format!(
        "{SRC_HEADER}
pub fn main() -> Result(Int, Nil) {{
  use a <- try(Ok(1))
  use b <- try(Ok(a))
  let c = a + b
  let d = c * 2
  Ok(d + c)
}}
"
    );
    let out = extract(
        &src,
        find_position_of("let c").select_until(find_position_of("a + b").under_last_char()),
    );
    let body = main_body(&out);
    assert!(body.contains("use a <- try(Ok(1))"), "{out}");
    assert!(body.contains("use b <- try(Ok(a))"), "{out}");
    assert!(body.contains("let d = c * 2"), "{out}");
    assert!(body.contains("Ok(d + c)"), "{out}");
    assert!(!body.contains("a + b"), "{out}");
    let rest = other_code(&out);
    assert!(rest.contains("a + b"), "{out}");
    assert!(!rest.contains("c * 2"), "{out}");
}

#[test]
fn q475_first_statements_of_outer_use_body_before_inner_use() {
    let src = format!(
        "{SRC_HEADER}
pub fn main() -> Result(Int, Nil) {{
  use a <- try(Ok(1))
  echo a as \"first\"
  echo a as \"second\"
  use b <- try(Ok(a))
  Ok(a + b)
}}
"
    );
    let out = extract(
        &src,
        find_position_of("echo").select_until(find_position_of("second\"").under_last_char()),
    );
    let body = main_body(&out);
    assert!(body.contains("use a <- try(Ok(1))"), "{out}");
    assert!(body.contains("use b <- try(Ok(a))"), "{out}");
    assert!(body.contains("Ok(a + b)"), "{out}");
    assert!(!body.contains("\"first\""), "{out}");
    assert!(!body.contains("\"second\""), "{out}");
    let rest = other_code(&out);
    assert!(rest.contains("echo a as \"first\""), "{out}");
    assert!(rest.contains("echo a as \"second\""), "{out}");
    assert!(!rest.contains("use b <-"), "{out}");
}

#[test]
fn q475_selecting_a_whole_use_still_extracts_the_use() {
    let src = format!(
        "{SRC_HEADER}
pub fn main() -> Result(Int, Nil) {{
  let x = 1
  use a <- try(Ok(x))
  let y = a + 1
  Ok(y)
}}
"
    );
    let out = extract(
        &src,
        find_position_of("use a").select_until(find_position_of("Ok(y)").under_last_char()),
    );
    let body = main_body(&out);
    assert!(body.contains("let x = 1"), "{out}");
    assert!(!body.contains("use a <-"), "{out}");
    assert!(!body.contains("let y"), "{out}");
    let rest = other_code(&out);
    assert!(rest.contains("use a <- try(Ok(x))"), "{out}");
    assert!(rest.contains("let y = a + 1"), "{out}");
}
