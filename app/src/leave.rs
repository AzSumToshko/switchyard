//! The questions the app puts to the main window's page before the window closes, the app quits or
//! an update restarts it, while the page holds unsaved changes. Each question has a number, sent
//! with it, and an answer counts only for the question it names: a page that answers a question
//! asked earlier, or that only says again what it holds, does not answer the newest one.
//!
//! The page says when it has a question on screen (`seen`). Only a page that never did is taken
//! as stuck, so a second Quit long after the first does not go ahead while the person is still
//! looking at the question. And an answer is never carried over from one kind of question to
//! another: a Quit does not say yes to an update, nor an update to a Quit. What the person asked
//! for wins over what the app starts on its own: an update the app starts while the person's Quit
//! or Install waits is the one turned down, never the person's.

use std::sync::mpsc::{channel, Receiver, Sender};
use std::time::{Duration, Instant};

/// What a question asks the page about.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum How {
    Quit,
    Update,
}

/// A question about quitting or updating that waits for the page's answer.
struct Waiting {
    id: u64,
    tell: Sender<bool>,
    at: Instant,
    /// The page said it shows the question: it is not stuck, the person has not answered yet.
    seen: bool,
    /// The person asked for this (the tray's Quit, Install in Settings), rather than the app on its own.
    by_person: bool,
    /// Kept so the tests can tell which question waits; the answers never depend on it.
    #[cfg_attr(not(test), allow(dead_code))]
    how: How,
}

/// What `Leave::ask` decided.
pub enum Asked {
    /// Ask the page with this number, and wait on the receiver for its answer.
    Wait(u64, Receiver<bool>),
    /// An earlier question was never shown by the page in the time a page that works takes: the
    /// page is taken as stuck, and the app goes ahead, as a second close of the window does.
    GoAhead,
    /// The app asked on its own while a question the person asked for waits: the answer is no,
    /// nothing is put to the page, and the person's question still waits.
    No,
}

#[derive(Default)]
pub struct Leave {
    last_id: u64,
    /// The question about quitting or updating, while it waits.
    waiting: Option<Waiting>,
    /// The question about closing the window, while it waits, when it was asked, and whether the page showed it.
    close: Option<(u64, Instant, bool)>,
    /// The newest question about closing the window, waiting or not: saving everything first says
    /// that nothing is unsaved, which stops the wait, and then answers this one with a close.
    last_close: u64,
}

impl Leave {
    fn next_id(&mut self) -> u64 {
        self.last_id += 1;
        self.last_id
    }

    /// A new question about quitting or updating. Only the newest is waited for: one asked before
    /// it is answered no, whatever its kind, so that an answer never counts for a question it was
    /// not given to. `stuck` is how long the page may take to show a question; `may_force` is true
    /// when the person asked for this (the tray's Quit, Install in Settings), which then goes ahead
    /// over a page that never showed the earlier one. An update the app starts on its own never does,
    /// and never displaces a question the person asked for: it is answered no itself.
    pub fn ask(&mut self, how: How, stuck: Duration, may_force: bool) -> Asked {
        if !may_force && self.waiting.as_ref().is_some_and(|waiting| waiting.by_person) {
            return Asked::No;
        }
        if let Some(earlier) = self.waiting.take() {
            let _ = earlier.tell.send(false);
            if may_force && !earlier.seen && earlier.at.elapsed() > stuck {
                return Asked::GoAhead;
            }
        }
        let id = self.next_id();
        let (tell, answer) = channel();
        self.waiting = Some(Waiting { id, tell, at: Instant::now(), seen: false, by_person: may_force, how });
        Asked::Wait(id, answer)
    }

    /// The page shows the question numbered `id`. A question asked after it is not marked.
    pub fn seen(&mut self, id: u64) {
        if let Some(waiting) = self.waiting.as_mut().filter(|waiting| waiting.id == id) {
            waiting.seen = true;
        }
        if let Some(close) = self.close.as_mut().filter(|close| close.0 == id) {
            close.2 = true;
        }
    }

    /// What the waiting question asks about, if one waits.
    #[cfg(test)]
    pub fn waiting(&self) -> Option<How> {
        self.waiting.as_ref().map(|waiting| waiting.how)
    }

    /// The page answered the question numbered `id`. Returns whether that question was waiting.
    pub fn answer(&mut self, id: u64, go: bool) -> bool {
        match self.waiting.take() {
            Some(waiting) if waiting.id == id => {
                let _ = waiting.tell.send(go);
                true
            }
            other => {
                self.waiting = other;
                false
            }
        }
    }

    /// The page is gone: whatever waits is answered. Returns whether something waited.
    pub fn answer_any(&mut self, go: bool) -> bool {
        self.close = None;
        self.waiting.take().map(|waiting| waiting.tell.send(go)).is_some()
    }

    /// The question numbered `id` went unanswered for as long as the app waits: it is forgotten,
    /// so that the next Quit or Install asks again instead of taking the silence as a stuck page.
    pub fn expire(&mut self, id: u64) {
        if self.waiting.as_ref().is_some_and(|waiting| waiting.id == id) {
            self.waiting = None;
        }
    }

    /// The window is being closed. Returns the number to ask the page with, or None when an earlier
    /// question about closing still waits (see `close_goes_through`).
    pub fn ask_close(&mut self) -> Option<u64> {
        if self.close.is_some() {
            return None;
        }
        let id = self.next_id();
        self.close = Some((id, Instant::now(), false));
        self.last_close = id;
        Some(id)
    }

    /// Whether a close may go through without the page: the page never showed its question in
    /// `stuck`. One it shows waits for the person, however long they take.
    pub fn close_goes_through(&self, stuck: Duration) -> bool {
        self.close.is_some_and(|(_, at, seen)| !seen && at.elapsed() > stuck)
    }

    /// Whether `id` is the newest question about closing the window. Answering it stops the wait.
    pub fn answer_close(&mut self, id: u64) -> bool {
        if id == 0 || id != self.last_close {
            return false;
        }
        self.close = None;
        true
    }

    /// Nothing is unsaved any more: a close needs no question, and the next one with unsaved
    /// changes asks afresh instead of counting the time since this one.
    pub fn forget_close(&mut self) {
        self.close = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const STUCK: Duration = Duration::from_secs(20);

    fn wait(asked: Asked) -> (u64, Receiver<bool>) {
        match asked {
            Asked::Wait(id, answer) => (id, answer),
            Asked::GoAhead => panic!("expected a question, not going ahead"),
            Asked::No => panic!("expected a question, not a no"),
        }
    }

    /// Lets `Duration::ZERO` count as passed.
    fn later() {
        std::thread::sleep(Duration::from_millis(5));
    }

    #[test]
    fn an_answer_counts_only_for_the_question_it_names() {
        let mut leave = Leave::default();
        let (id, answer) = wait(leave.ask(How::Quit, STUCK, true));
        assert!(!leave.answer(id + 1, true), "an answer to another question");
        assert!(answer.try_recv().is_err());
        assert!(leave.answer(id, false));
        assert_eq!(answer.try_recv(), Ok(false));
        assert!(!leave.answer(id, true), "answered twice");
    }

    #[test]
    fn a_newer_question_answers_the_earlier_one_with_no() {
        let mut leave = Leave::default();
        let (first, first_answer) = wait(leave.ask(How::Quit, STUCK, true));
        let (second, _) = wait(leave.ask(How::Quit, STUCK, true));
        assert_ne!(first, second);
        assert_eq!(first_answer.try_recv(), Ok(false));
        assert!(!leave.answer(first, true), "the earlier question no longer waits");
        assert!(leave.answer(second, true));
    }

    #[test]
    fn a_question_left_unanswered_is_forgotten_so_the_next_one_asks_again() {
        let mut leave = Leave::default();
        let (id, _) = wait(leave.ask(How::Quit, Duration::ZERO, true));
        // The app gave up waiting.
        leave.expire(id);
        later();
        // Without forgetting it, this one would have gone ahead unasked (the earlier one is "stuck").
        assert!(matches!(leave.ask(How::Quit, Duration::ZERO, true), Asked::Wait(..)));
    }

    #[test]
    fn expiring_an_old_question_leaves_a_newer_one_waiting() {
        let mut leave = Leave::default();
        let (first, _) = wait(leave.ask(How::Quit, STUCK, true));
        let (second, _) = wait(leave.ask(How::Quit, STUCK, true));
        leave.expire(first);
        assert!(leave.answer(second, true));
    }

    #[test]
    fn a_page_that_never_showed_the_question_lets_a_second_quit_go_ahead() {
        let mut leave = Leave::default();
        let (_, answer) = wait(leave.ask(How::Quit, Duration::ZERO, true));
        later();
        assert!(matches!(leave.ask(How::Quit, Duration::ZERO, true), Asked::GoAhead));
        // The first Quit is not the one that goes on: it is told no, the second goes ahead.
        assert_eq!(answer.try_recv(), Ok(false));
    }

    #[test]
    fn a_second_quit_long_after_the_first_asks_again_while_the_question_is_on_screen() {
        let mut leave = Leave::default();
        let (first, first_answer) = wait(leave.ask(How::Quit, Duration::ZERO, true));
        leave.seen(first);
        later();
        // More than the time a page takes has passed, but the person is looking at the question.
        let (second, _) = wait(leave.ask(How::Quit, Duration::ZERO, true));
        assert_eq!(first_answer.try_recv(), Ok(false));
        assert!(!leave.answer(first, true), "the old dialog cannot answer the new question");
        assert!(leave.answer(second, true));
    }

    #[test]
    fn a_tray_quit_never_answers_a_waiting_update_question_yes() {
        // The update the app started on its own asks; the page shows the question; 20 seconds later
        // the person chooses Quit in the tray.
        let mut leave = Leave::default();
        let (update, update_answer) = wait(leave.ask(How::Update, Duration::ZERO, false));
        assert_eq!(leave.waiting(), Some(How::Update));
        leave.seen(update);
        later();
        let (quit, _) = wait(leave.ask(How::Quit, Duration::ZERO, true));
        assert_eq!(update_answer.try_recv(), Ok(false), "the update does not go ahead");
        assert_eq!(leave.waiting(), Some(How::Quit));
        assert!(!leave.answer(update, true), "the update's dialog no longer answers anything");
        assert!(leave.answer(quit, true));

        // The same with a page that never showed the update question: the Quit goes ahead, the update still hears no.
        let mut leave = Leave::default();
        let (_, update_answer) = wait(leave.ask(How::Update, Duration::ZERO, false));
        later();
        assert!(matches!(leave.ask(How::Quit, Duration::ZERO, true), Asked::GoAhead));
        assert_eq!(update_answer.try_recv(), Ok(false));
    }

    #[test]
    fn an_update_the_app_starts_on_its_own_never_goes_ahead_over_a_silent_page() {
        let mut leave = Leave::default();
        let (quit, quit_answer) = wait(leave.ask(How::Quit, Duration::ZERO, true));
        later();
        assert!(matches!(leave.ask(How::Update, Duration::ZERO, false), Asked::No));
        assert!(quit_answer.try_recv().is_err(), "and it does not answer the Quit at all");
        assert!(leave.answer(quit, true));
    }

    #[test]
    fn an_update_the_app_starts_on_its_own_never_cancels_the_persons_quit() {
        // The person chooses Quit in the tray; the page shows the question; the updater asks at the same moment.
        let mut leave = Leave::default();
        let (quit, quit_answer) = wait(leave.ask(How::Quit, STUCK, true));
        leave.seen(quit);
        assert!(matches!(leave.ask(How::Update, STUCK, false), Asked::No), "the update is the one turned down");
        assert_eq!(leave.waiting(), Some(How::Quit));
        assert!(quit_answer.try_recv().is_err(), "the Quit still waits for the person");
        assert!(leave.answer(quit, true));
        assert_eq!(quit_answer.try_recv(), Ok(true));

        // The same before the page has shown the Quit, and with Install in Settings waiting.
        let mut leave = Leave::default();
        let (install, install_answer) = wait(leave.ask(How::Update, STUCK, true));
        assert!(matches!(leave.ask(How::Update, STUCK, false), Asked::No));
        assert!(install_answer.try_recv().is_err());
        assert!(leave.answer(install, true));

        // Once the person's question is answered, the app's own update asks as before.
        assert!(matches!(leave.ask(How::Update, STUCK, false), Asked::Wait(..)));
    }

    #[test]
    fn the_persons_quit_still_displaces_the_apps_own_update_question() {
        let mut leave = Leave::default();
        let (update, update_answer) = wait(leave.ask(How::Update, STUCK, false));
        let (quit, _) = wait(leave.ask(How::Quit, STUCK, true));
        assert_eq!(update_answer.try_recv(), Ok(false));
        assert!(!leave.answer(update, true));
        // A second update of the app's own while that Quit waits changes nothing.
        assert!(matches!(leave.ask(How::Update, STUCK, false), Asked::No));
        assert!(leave.answer(quit, true));
    }

    #[test]
    fn seeing_an_old_question_does_not_mark_a_newer_one() {
        let mut leave = Leave::default();
        let (first, _) = wait(leave.ask(How::Quit, STUCK, true));
        let (_second, _) = wait(leave.ask(How::Quit, STUCK, true));
        // The page reports, late, that it showed the first question.
        leave.seen(first);
        later();
        assert!(matches!(leave.ask(How::Quit, Duration::ZERO, true), Asked::GoAhead), "the newer one was never shown");
    }

    #[test]
    fn closing_the_window_is_asked_once_and_answered_by_number() {
        let mut leave = Leave::default();
        let id = leave.ask_close().expect("asked");
        assert_eq!(leave.ask_close(), None, "a second close waits for the answer");
        assert!(!leave.close_goes_through(STUCK));
        later();
        assert!(leave.close_goes_through(Duration::ZERO), "a page that does not answer cannot keep the window open");
        assert!(!leave.answer_close(id + 1));
        assert!(leave.answer_close(id));
        assert!(leave.ask_close().is_some(), "answered: the next close asks again");
    }

    #[test]
    fn a_close_question_on_screen_is_not_taken_for_a_stuck_page() {
        let mut leave = Leave::default();
        let id = leave.ask_close().expect("asked");
        leave.seen(id);
        later();
        assert!(!leave.close_goes_through(Duration::ZERO));
    }

    #[test]
    fn saving_everything_and_then_closing_closes() {
        let mut leave = Leave::default();
        let id = leave.ask_close().expect("asked");
        // The page saved everything: it says nothing is unsaved, then answers with a close.
        leave.forget_close();
        assert!(leave.answer_close(id));
    }

    #[test]
    fn an_answer_to_a_quit_question_is_not_taken_for_closing_the_window() {
        let mut leave = Leave::default();
        let close = leave.ask_close().expect("asked");
        let (quit, _) = wait(leave.ask(How::Quit, STUCK, true));
        assert!(leave.answer(quit, false));
        assert!(!leave.answer_close(quit));
        assert!(!leave.answer(close, true), "the close question is not a quit question");
        assert!(leave.answer_close(close));
        assert!(!leave.answer_close(0));
    }

    #[test]
    fn a_page_that_is_gone_answers_everything() {
        let mut leave = Leave::default();
        let (_, answer) = wait(leave.ask(How::Quit, STUCK, true));
        leave.ask_close();
        assert!(leave.answer_any(true));
        assert_eq!(answer.try_recv(), Ok(true));
        assert!(leave.ask_close().is_some());
    }
}
