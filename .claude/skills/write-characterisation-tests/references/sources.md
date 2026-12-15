# Characterisation testing sources

What each source contributes to the `write-characterisation-tests` skill. The
skill is adapted from the `write-bdd-scenarios` skill of the PersonalFinanceTracker
project; the parts kept from it are marked.

| Source | Used for |
|---|---|
| Michael Feathers, *Working Effectively with Legacy Code* (Prentice Hall, 2004), chapter 13 "I need to make a change, but I don't know what tests to write" | Characterisation tests pin what the code does, not what it should do. The procedure: put the code in a harness, write an assertion you expect to fail, let the failure tell you the behaviour, change the test to expect it. Characterise the area you are about to change. Pin bugs; fix them separately. |
| Mark Seemann, [A red-green-refactor checklist](https://blog.ploeh.dk/2019/10/21/a-red-green-refactor-checklist/) (2019-10-21) | Kept from the BDD skill, inverted: a characterisation test must pass first, then be shown to fail on an assertion when the code is broken (the sensing pass). |
| Mutation testing (the idea behind tools such as Stryker and PIT) | The sensing pass is a manual, targeted mutation: change one rule, a test must fail. |
| Dave Farley, acceptance-testing talks and ATDD guide | Kept from the BDD skill: four layers (test case, DSL, protocol driver, system). Only the driver knows the DOM. |
| Seb Rose and Gáspár Nagy, BRIEF (*Formulation*, BDD Books) | Kept from the BDD skill, for test names and data: business language, real data, essential details only, one rule per test. |
| Testing Library, [Guiding principles](https://testing-library.com/docs/guiding-principles) and [query priority](https://testing-library.com/docs/queries/about/#priority) | Test the way the user uses the app. Roles and labels first, test IDs last. |
| Kent C. Dodds, [Common mistakes with React Testing Library](https://kentcdodds.com/blog/common-mistakes-with-react-testing-library) (2020) | `screen`, `findBy` for async, `queryBy` only for absence, no side effects or several assertions inside `waitFor`, `userEvent` over `fireEvent`. |
| This project: `docs/plans/user-ui-hexagonal-refactor.md` and phase 0 (`src/test-support/`, `whole-app.smoke.test.tsx`) | Step 1 of the phase template, the scenario catalogue, "do not write tests for moved code", "a characterisation test does not change after its commit", the findings file, and the fake backend / fake WebSocket / factories the tests use. |
