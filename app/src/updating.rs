//! The order in which the automatic update decides, kept apart from the waiting and asking so it
//! can be tested: work that runs holds it back first, then a main window left open (for an update
//! nobody agreed to), then unsaved changes the page asked to keep; only then is the update
//! downloaded. The page is asked about unsaved changes after the download, never before: the
//! download may take minutes, and changes made meanwhile must not be lost to the restart. After
//! each step everything is looked at again, so work that started during the download or while the
//! page was asked holds the update back as well.

/// What is known at one moment, for one version.
#[derive(Clone, Copy, Debug, Default)]
pub struct Facts {
    /// A task is running, the daemon's answer is not known, or a program runs in a terminal.
    pub busy: bool,
    /// The main window is open and the user did not ask for this version: an update nobody asked
    /// for waits for the window to be closed.
    pub waits_for_window: bool,
    /// The page has unsaved changes now.
    pub unsaved: bool,
    /// The page was asked about this version before and said not yet, and the changes are still
    /// not saved: it is not asked again until they are.
    pub held_by_page: bool,
    /// This version is downloaded.
    pub downloaded: bool,
    /// The page's answer since the download: None when it was not asked.
    pub page: Option<bool>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Step {
    /// Work is running: try again in a few minutes (and say once that the update waits).
    WaitForWork,
    /// The main window is open: try again in a few minutes.
    WaitForWindow,
    /// The page keeps unsaved changes: try again once they are saved or the window is closed.
    WaitForSave,
    Download,
    /// Ask the page whether the app may restart, now that the update is here.
    AskPage,
    Install,
}

/// The next step, from what is known now.
pub fn next(now: Facts) -> Step {
    if now.busy {
        return Step::WaitForWork;
    }
    if now.waits_for_window {
        return Step::WaitForWindow;
    }
    if now.page == Some(false) || (now.page.is_none() && now.held_by_page) {
        return Step::WaitForSave;
    }
    if !now.downloaded {
        return Step::Download;
    }
    if now.unsaved && now.page.is_none() {
        return Step::AskPage;
    }
    Step::Install
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unsaved_changes_made_during_the_download_are_asked_about_before_the_install() {
        // Nothing unsaved when the update was found: it is downloaded without a question.
        let found = Facts::default();
        assert_eq!(next(found), Step::Download);
        // Changes were made while it downloaded: the page is asked now, after the download.
        let downloaded = Facts { downloaded: true, unsaved: true, ..found };
        assert_eq!(next(downloaded), Step::AskPage);
        // Yes: installed. Not yet: it waits for the changes to be saved.
        assert_eq!(next(Facts { page: Some(true), ..downloaded }), Step::Install);
        assert_eq!(next(Facts { page: Some(false), ..downloaded }), Step::WaitForSave);
    }

    #[test]
    fn the_page_is_never_asked_before_the_download() {
        assert_eq!(next(Facts { unsaved: true, ..Facts::default() }), Step::Download);
    }

    #[test]
    fn work_holds_the_update_back_before_and_after_the_question() {
        assert_eq!(next(Facts { busy: true, ..Facts::default() }), Step::WaitForWork);
        // Work started while the page was asked: the yes does not install over it.
        assert_eq!(next(Facts { busy: true, downloaded: true, unsaved: true, page: Some(true), ..Facts::default() }), Step::WaitForWork);
        // Work started during the download.
        assert_eq!(next(Facts { busy: true, downloaded: true, ..Facts::default() }), Step::WaitForWork);
    }

    #[test]
    fn an_update_nobody_asked_for_waits_for_the_main_window_and_for_saved_changes() {
        assert_eq!(next(Facts { waits_for_window: true, downloaded: true, ..Facts::default() }), Step::WaitForWindow);
        // The page said not yet for this version, and the changes are still not saved: not asked again.
        assert_eq!(next(Facts { held_by_page: true, unsaved: true, ..Facts::default() }), Step::WaitForSave);
        // Saved since: downloaded, and nothing is asked.
        assert_eq!(next(Facts { downloaded: true, ..Facts::default() }), Step::Install);
    }
}
