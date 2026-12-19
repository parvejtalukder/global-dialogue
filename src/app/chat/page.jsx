"use client";

import { useEffect, useState } from "react";
import ChatSidebar from "@/components/chat/ChatSidebar";
import ChatWindow from "@/components/chat/ChatWindow";
import DeleteMessageDialog from "@/components/chat/DeleteMessageDialog";
import GroupWindow from "@/components/groups/GroupWindow";
import Loader from "@/components/Loader";
import SelectLanguage from "@/components/popups/SelectLanguage";
import useChat from "@/hooks/useChat";
import useGroups from "@/hooks/useGroups";
import { isSystemAdminUser } from "@/lib/client/roles";
import { isListHidden } from "@/lib/client/groupNav";

const Chat = () => {
  const {
    loading,
    dbUser,
    user,
    socket,

    showLanguagePopup,
    setShowLanguagePopup,
    handleLanguageSelect,

    activeTab,
    handleTabChange,
    handleFindPeople,

    conversations,
    visiblePeople,

    search,
    setSearch,

    selectedUser,
    openChat,
    closeMobileChat,
    mobileChatOpen,

    messages,
    loadingMessages,
    currentUserId,
    sending,
    draft,
    setDraft,
    handleSend,
    handleSendImage,

    requestDeleteMessage,
    cancelDeleteMessage,
    confirmDeleteMessage,
    pendingDelete,
    deletingMessageId,

    editMessage,
    savingEditId,

    error,
    dismissError,

    loadingList,
    bottomRef,
    connectionStatus,
    recovered,
  } = useChat();

  const isSystemAdmin = isSystemAdminUser(user);
  const groups = useGroups({ socket, dbUser, isSystemAdmin });

  // The video meeting, when open, takes over the workspace: the leftmost list (users &
  // conversations) is hidden so the stage + chat rail get the whole screen. `meetingEnabled`
  // is part of the condition, so switching to another group restores the list immediately.
  const [meetingOpen, setMeetingOpen] = useState(false);
  const meetingWorkspaceOpen = Boolean(meetingOpen && groups.selected?.meetingEnabled);

  useEffect(() => {
    if (!loading && dbUser?._id) void groups.loadGroups();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, dbUser?._id]);

  if (loading) return <Loader />;

  return (
    <>
      <SelectLanguage
        open={showLanguagePopup}
        onOpenChange={setShowLanguagePopup}
        currentLanguage={dbUser?.language}
        onLanguageSelect={handleLanguageSelect}
      />

      {/* Confirmation for the destructive action, rendered at page level (like the language
          popup) so nothing inside the chat list can unmount it mid-flow. It stays open while
          the DELETE is in flight: `busy` is the in-flight message id. */}
      <DeleteMessageDialog
        open={Boolean(pendingDelete)}
        busy={Boolean(deletingMessageId)}
        onCancel={cancelDeleteMessage}
        onConfirm={confirmDeleteMessage}
      />

      <main className="h-dvh min-h-[480px] w-full bg-slate-50 md:p-4 lg:p-6">
        <div className="mx-auto flex h-full max-w-[1600px] overflow-hidden border-slate-200 bg-white md:rounded-2xl md:border md:shadow-sm">
          {/* During an active call the leftmost list (people + conversations) is RETIRED so the
              clean video stage and the right-side caption/chat rail get the whole workspace. It
              returns the moment the meeting is closed or another group is opened. */}
          {!meetingWorkspaceOpen && (
          <ChatSidebar
            meetingActive={meetingWorkspaceOpen}
            mobileChatOpen={mobileChatOpen}
            listHidden={isListHidden({ mobileChatOpen, groupSelected: Boolean(groups.selected) })}
            activeTab={activeTab}
            onTabChange={handleTabChange}
            conversationsCount={conversations.length}
            search={search}
            onSearchChange={setSearch}
            loadingList={loadingList}
            visiblePeople={visiblePeople}
            selectedUser={selectedUser}
            onSelectPerson={(person) => {
              groups.close();
              openChat(person);
            }}
            onFindPeople={handleFindPeople}
            groups={groups.groups}
            selectedGroupId={groups.selected?._id}
            groupsBusy={groups.busy}
            onOpenGroup={groups.open}
            onRequestJoinGroup={groups.requestJoin}
            isSystemAdmin={isSystemAdmin}
            onCreateGroup={groups.createGroup}
            groupsError={groups.groupsError}
            groupsLoading={groups.groupsLoading}
            onRetryGroups={groups.loadGroups}
            groupsRequestingIds={groups.requestingIds}
            groupsRequestError={groups.requestError}
          />
          )}

          {groups.selected ? (
            <GroupWindow
              detail={groups.detail}
              turns={groups.turns}
              joinRequests={groups.joinRequests}
              isAdmin={groups.isAdmin}
              isSystemAdmin={isSystemAdmin}
              currentUserId={groups.currentUserId}
              readerLanguage={groups.readerLanguage}
              languageBusy={groups.languageBusy}
              languageNotice={groups.languageNotice}
              speaking={groups.speaking}
              busy={groups.busy}
              error={groups.error}
              onClose={groups.close}
              onLeave={groups.leave}
              onStart={groups.startSpeaking}
              onStop={groups.stopSpeaking}
              onGrant={groups.grantFloor}
              onEnd={groups.endTurn}
              onTransfer={groups.transferFloor}
              onRemove={groups.removeMember}
              onAssignAdmin={groups.assignAdmin}
              onDecide={groups.decideJoinRequest}
              onRaiseHand={groups.raiseHand}
              onLowerHand={groups.lowerHand}
              onRemoveHand={groups.removeHand}
              onClearHands={groups.clearHands}
              onSetTurnLimit={groups.setTurnLimit}
              onSendMessage={groups.sendMessage}
              onSendMessageImage={groups.sendMessageImage}
              onEditMessage={groups.editMessage}
              onDeleteMessage={groups.deleteMessage}
              sendingMessage={groups.sendingMessage}
              deletingMessageId={groups.deletingMessageId}
              connectionStatus={groups.connectionStatus}
              recovered={groups.recovered}
              officialMode={groups.officialMode}
              muteAllAt={groups.muteAllAt}
              allowMicsAt={groups.allowMicsAt}
              meetingInfo={groups.meetingInfo}
              onSetOfficialMode={groups.setOfficialMode}
              onMuteAll={groups.muteAllGuests}
              onAllowGuestMics={groups.allowGuestMics}
              onMeetingOpenChange={setMeetingOpen}
            />
          ) : (
            <ChatWindow
              selectedUser={selectedUser}
              messages={messages}
              loadingMessages={loadingMessages}
              currentUserId={currentUserId}
              mobileChatOpen={mobileChatOpen}
              error={error}
              draft={draft}
              sending={sending}
              bottomRef={bottomRef}
              onBack={closeMobileChat}
              onDraftChange={setDraft}
              onSend={handleSend}
              onSendImage={handleSendImage}
              onRequestDelete={requestDeleteMessage}
              deletingMessageId={deletingMessageId}
              onSaveEdit={editMessage}
              savingEditId={savingEditId}
              onDismissError={dismissError}
              onExploreMembers={handleFindPeople}
              onRequestLanguageSetup={() => setShowLanguagePopup(true)}
              connectionStatus={connectionStatus}
              recovered={recovered}
            />
          )}
        </div>
      </main>
    </>
  );
};

export default Chat;
