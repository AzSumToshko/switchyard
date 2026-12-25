//! The questions the app puts to the main window's page before the window closes, the app quits or
//! an update restarts it, while the page holds unsaved changes. Each question has a number, sent
//! with it, and an answer counts only for the question it names: a page that answers a question
//! asked earlier, or that only says again what it holds, does not answer the newest one.

use std::sync::mpsc::{channel, Receiver, Sender};
use std::time::{Duration, Instant};

/// A question about quitting or updating that waits for the page's answer.
struct Waiting {
    id: u64,
    tell: Sender<bool>,
    at: Instant,
}

/// What `Leave::ask` decided.
pub enum Asked {
    /// Ask the page with this number, and wait on the receiver for its answer.
    Wait(u64, Receiver<bool>),
    /// An earlier question went unanswered for longer than a page that works takes: it is taken as
    /// stuck, and the app goes ahead, as a second close of the window does.
    GoAhead,
}

#[derive(Default)]
pub struct Leave {
    last_id: u64,
    /// The question about quitting or updating, while it waits.
    waiting: Option<Waiting>,
    /// The question about closing the window, while it waits, and when it was asked.
    close: Option<(u64, Instant)>,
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
    /// it is given the answer a stuck page's would get. `stuck` is how long an answer may take.
    pub fn ask(&mut self, stuck: Duration) -> Asked {
        if let Some(earlier) = self.waiting.take() {
            let gone = earlier.at.elapsed() > stuck;
            let _ = earlier.tell.send(gone);
            if gone {
                return Asked::GoAhead;
            }
        }
        let id = self.next_id();
        let (tell, answer) = channel();
        self.waiting = Some(Waiting { id, tell, at: Instant::now() });
        Asked::Wait(id, answer)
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
        self.close = Some((id, Instant::now()));
        self.last_close = id;
        Some(id)
    }

    /// Whether a close may go through without the page: its question has gone unanswered for longer
    /// than `stuck`.
    pub fn close_goes_through(&self, stuck: Duration) -> bool {
        self.close.is_some_and(|(_, at)| at.elapsed() > stuck)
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
            Asked::GoAhead => panic!("expected a question"),
        }
    }

    #[test]
    fn an_answer_counts_only_for_the_question_it_names() {
        let mut leave = Leave::default();
        let (id, answer) = wait(leave.ask(STUCK));
        assert!(!leave.answer(id + 1, true), "an answer to another question");
        assert!(answer.try_recv().is_err());
        assert!(leave.answer(id, false));
        assert_eq!(answer.try_recv(), Ok(false));
        assert!(!leave.answer(id, true), "answered twice");
    }

    #[test]
    fn a_newer_question_answers_the_earlier_one_with_no() {
        let mut leave = Leave::default();
        let (first, first_answer) = wait(leave.ask(STUCK));
        let (second, _) = wait(leave.ask(STUCK));
        assert_ne!(first, second);
        assert_eq!(first_answer.try_recv(), Ok(false));
        assert!(!leave.answer(first, true), "the earlier question no longer waits");
        assert!(leave.answer(second, true));
    }

    #[test]
    fn a_question_left_unanswered_is_forgotten_so_the_next_one_asks_again() {
        let mut leave = Leave::default();
        let (id, _) = wait(leave.ask(Duration::ZERO));
        // The app gave up waiting.
        leave.expire(id);
        std::thread::sleep(Duration::from_millis(5));
        // Without forgetting it, this one would have gone ahead unasked (the earlier one is "stuck").
        assert!(matches!(leave.ask(Duration::ZERO), Asked::Wait(..)));
    }

    #[test]
    fn expiring_an_old_question_leaves_a_newer_one_waiting() {
        let mut leave = Leave::default();
        let (first, _) = wait(leave.ask(STUCK));
        let (second, _) = wait(leave.ask(STUCK));
        leave.expire(first);
        assert!(leave.answer(second, true));
    }

    #[test]
    fn a_stuck_page_lets_the_next_question_go_ahead() {
        let mut leave = Leave::default();
        let (_, answer) = wait(leave.ask(Duration::ZERO));
        std::thread::sleep(Duration::from_millis(5));
        assert!(matches!(leave.ask(Duration::ZERO), Asked::GoAhead));
        assert_eq!(answer.try_recv(), Ok(true));
    }

    #[test]
    fn closing_the_window_is_asked_once_and_answered_by_number() {
        let mut leave = Leave::default();
        let id = leave.ask_close().expect("asked");
        assert_eq!(leave.ask_close(), None, "a second close waits for the answer");
        assert!(!leave.close_goes_through(STUCK));
        std::thread::sleep(Duration::from_millis(5));
        assert!(leave.close_goes_through(Duration::ZERO), "a page that does not answer cannot keep the window open");
        assert!(!leave.answer_close(id + 1));
        assert!(leave.answer_close(id));
        assert!(leave.ask_close().is_some(), "answered: the next close asks again");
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
        let (quit, _) = wait(leave.ask(STUCK));
        assert!(leave.answer(quit, false));
        assert!(!leave.answer_close(quit));
        assert!(!leave.answer(close, true), "the close question is not a quit question");
        assert!(leave.answer_close(close));
        assert!(!leave.answer_close(0));
    }

    #[test]
    fn a_page_that_is_gone_answers_everything() {
        let mut leave = Leave::default();
        let (_, answer) = wait(leave.ask(STUCK));
        leave.ask_close();
        assert!(leave.answer_any(true));
        assert_eq!(answer.try_recv(), Ok(true));
        assert!(leave.ask_close().is_some());
    }
}
