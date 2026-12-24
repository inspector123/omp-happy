import * as React from 'react';
import { View, Text, TouchableOpacity, ActivityIndicator, TextInput } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { ToolViewProps } from './_all';
import { ToolSectionView } from '../ToolSectionView';
import { sessionAllow } from '@/sync/ops';
import { t } from '@/text';
import { Ionicons } from '@expo/vector-icons';
import { Modal } from '@/modal';
import {
    AskQuestion,
    buildAskAnswers,
    getAnswerValues,
    isQuestionAnswered,
    OTHER_OPTION_INDEX,
} from './askUserQuestionAnswers';

interface AskUserQuestionInput {
    questions: AskQuestion[];
    inputKind?: 'password';
}

// Styles MUST be defined outside the component to prevent infinite re-renders
// with react-native-unistyles. The theme is passed as a function parameter.
const styles = StyleSheet.create((theme) => ({
    container: {
        gap: 16,
    },
    questionSection: {
        gap: 8,
    },
    headerChip: {
        alignSelf: 'flex-start',
        backgroundColor: theme.colors.surfaceHighest,
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 4,
        marginBottom: 4,
    },
    headerText: {
        fontSize: 12,
        fontWeight: '600',
        color: theme.colors.textSecondary,
        textTransform: 'uppercase',
    },
    questionText: {
        fontSize: 15,
        fontWeight: '500',
        color: theme.colors.text,
        marginBottom: 8,
    },
    passwordInput: {
        minHeight: 44,
        borderWidth: 1,
        borderColor: theme.colors.divider,
        borderRadius: 8,
        paddingHorizontal: 12,
        paddingVertical: 10,
        fontSize: 15,
        color: theme.colors.text,
        backgroundColor: theme.colors.input.background,
    },
    optionsContainer: {
        gap: 4,
    },
    optionButton: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        paddingVertical: 12,
        paddingHorizontal: 12,
        borderRadius: 8,
        backgroundColor: 'transparent',
        borderWidth: 1,
        borderColor: theme.colors.divider,
        gap: 10,
        minHeight: 44, // Minimum touch target for mobile
    },
    optionButtonSelected: {
        backgroundColor: theme.colors.surfaceHigh,
        borderColor: theme.colors.radio.active,
    },
    optionButtonDisabled: {
        opacity: 0.6,
    },
    radioOuter: {
        width: 20,
        height: 20,
        borderRadius: 10,
        borderWidth: 2,
        borderColor: theme.colors.textSecondary,
        alignItems: 'center',
        justifyContent: 'center',
        marginTop: 2,
    },
    radioOuterSelected: {
        borderColor: theme.colors.radio.active,
    },
    radioInner: {
        width: 10,
        height: 10,
        borderRadius: 5,
        backgroundColor: theme.colors.radio.dot,
    },
    checkboxOuter: {
        width: 20,
        height: 20,
        borderRadius: 4,
        borderWidth: 2,
        borderColor: theme.colors.textSecondary,
        alignItems: 'center',
        justifyContent: 'center',
        marginTop: 2,
    },
    checkboxOuterSelected: {
        borderColor: theme.colors.radio.active,
        backgroundColor: theme.colors.radio.active,
    },
    optionContent: {
        flex: 1,
    },
    optionLabel: {
        fontSize: 14,
        fontWeight: '500',
        color: theme.colors.text,
    },
    optionDescription: {
        fontSize: 13,
        color: theme.colors.textSecondary,
        marginTop: 2,
    },
    actionsContainer: {
        flexDirection: 'row',
        gap: 12,
        marginTop: 8,
        justifyContent: 'flex-end',
    },
    submitButton: {
        backgroundColor: theme.colors.button.primary.background,
        paddingHorizontal: 20,
        paddingVertical: 12,
        borderRadius: 8,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        minHeight: 44, // Minimum touch target for mobile
    },
    submitButtonDisabled: {
        opacity: 0.5,
    },
    submitButtonText: {
        color: theme.colors.button.primary.tint,
        fontSize: 14,
        fontWeight: '600',
    },
    submittedContainer: {
        gap: 8,
    },
    submittedItem: {
        flexDirection: 'row',
        gap: 8,
    },
    submittedHeader: {
        fontSize: 13,
        fontWeight: '600',
        color: theme.colors.textSecondary,
    },
    submittedValue: {
        fontSize: 13,
        color: theme.colors.text,
        flex: 1,
    },
}));

export const AskUserQuestionView = React.memo<ToolViewProps>(({ tool, sessionId }) => {
    const { theme } = useUnistyles();
    const [selections, setSelections] = React.useState<Map<number, Set<number>>>(new Map());
    const [customAnswers, setCustomAnswers] = React.useState<Map<number, string>>(new Map());
    const [isSubmitting, setIsSubmitting] = React.useState(false);
    const [isSubmitted, setIsSubmitted] = React.useState(false);
    const [secretAnswer, setSecretAnswer] = React.useState('');

    // Parse input
    const input = tool.input as AskUserQuestionInput | undefined;
    const questions = input?.questions;
    const isPasswordPrompt = input?.inputKind === 'password';

    if (!questions || !Array.isArray(questions) || questions.length === 0) {
        return null;
    }

    const isRunning = tool.state === 'running';
    const permissionId = tool.permission?.id;
    const canInteract = isRunning && !isSubmitting && !isSubmitted;

    const allQuestionsAnswered = isPasswordPrompt
        ? secretAnswer.length > 0
        : questions.every((_, qIndex) => isQuestionAnswered(qIndex, selections, customAnswers));

    const handleOptionToggle = React.useCallback((questionIndex: number, optionIndex: number, multiSelect: boolean) => {
        if (!canInteract) return;

        setSelections(prev => {
            const newMap = new Map(prev);
            const currentSet = newMap.get(questionIndex) || new Set();

            if (multiSelect) {
                // Toggle for multi-select
                const newSet = new Set(currentSet);
                if (newSet.has(optionIndex)) {
                    newSet.delete(optionIndex);
                } else {
                    newSet.add(optionIndex);
                }
                newMap.set(questionIndex, newSet);
            } else {
                // Replace for single-select
                newMap.set(questionIndex, new Set([optionIndex]));
            }

            return newMap;
        });
    }, [canInteract]);

    const handleOtherPress = React.useCallback(async (questionIndex: number, multiSelect: boolean) => {
        if (!canInteract) return;
        const question = questions[questionIndex];
        if (!question) return;

        const response = await Modal.prompt(
            t('tools.askUserQuestion.other'),
            question.question,
            {
                placeholder: t('tools.askUserQuestion.otherPlaceholder'),
                defaultValue: customAnswers.get(questionIndex) ?? '',
                cancelText: t('common.cancel'),
                confirmText: t('tools.askUserQuestion.submit'),
            },
        );
        if (response === null || response === undefined) return;

        const value = response.trim();
        setCustomAnswers(previous => {
            const next = new Map(previous);
            if (value) next.set(questionIndex, value);
            else next.delete(questionIndex);
            return next;
        });
        setSelections(previous => {
            const next = new Map(previous);
            const selected = multiSelect
                ? new Set(previous.get(questionIndex) ?? [])
                : new Set<number>();
            if (value) selected.add(OTHER_OPTION_INDEX);
            else selected.delete(OTHER_OPTION_INDEX);
            next.set(questionIndex, selected);
            return next;
        });
    }, [canInteract, customAnswers, questions]);


    const handleSubmit = React.useCallback(async () => {
        if (!sessionId || !permissionId || !allQuestionsAnswered || isSubmitting) return;

        setIsSubmitting(true);

        const answers = isPasswordPrompt
            ? { password: secretAnswer }
            : buildAskAnswers(questions, selections, customAnswers);

        try {
            // AskUserQuestion expects answers to be returned as part of the tool input,
            // not as a follow-up plain text message.
            await sessionAllow(sessionId, permissionId, undefined, undefined, 'approved', { answers });
            setIsSubmitted(true);
        } catch (error) {
            console.error('Failed to submit answer:', error);
        } finally {
            setIsSubmitting(false);
        }
    }, [sessionId, permissionId, questions, selections, customAnswers, allQuestionsAnswered, isSubmitting, isPasswordPrompt, secretAnswer]);

    // A card resolved remotely (its command ended, or the turn aborted) has
    // no local answer; show the resolution text instead of a bare dash.
    const resultText = typeof tool.result === 'string' ? tool.result.trim() : '';

    // Show submitted state
    if (isSubmitted || tool.state === 'completed' || tool.state === 'error') {
        return (
            <ToolSectionView>
                <View style={styles.submittedContainer}>
                    {questions.map((q) => (
                        <View key={q.id ?? q.question} style={styles.submittedItem}>
                            <Text style={styles.submittedHeader}>{q.header}:</Text>
                            <Text style={styles.submittedValue}>
                                {(() => {
                                    const localValue = isPasswordPrompt
                                        ? (isSubmitted ? '••••••••' : '')
                                        : getAnswerValues(q, questions.indexOf(q), selections, customAnswers).join(', ');
                                    if (localValue) return localValue;
                                    return resultText || '-';
                                })()}
                            </Text>
                        </View>
                    ))}
                </View>
            </ToolSectionView>
        );
    }

    return (
        <ToolSectionView>
            <View style={styles.container}>
                {questions.map((question, qIndex) => {
                    const selectedOptions = selections.get(qIndex) || new Set();
                    const isOtherSelected = selectedOptions.has(OTHER_OPTION_INDEX);

                    return (
                        <View key={qIndex} style={styles.questionSection}>
                            <View style={styles.headerChip}>
                                <Text style={styles.headerText}>{question.header}</Text>
                            </View>
                            <Text style={styles.questionText}>{question.question}</Text>
                            {isPasswordPrompt ? (
                                <TextInput
                                    value={secretAnswer}
                                    onChangeText={setSecretAnswer}
                                    secureTextEntry
                                    autoCapitalize="none"
                                    autoCorrect={false}
                                    autoFocus
                                    editable={canInteract}
                                    onSubmitEditing={() => {
                                        if (allQuestionsAnswered) void handleSubmit();
                                    }}
                                    placeholder="Password"
                                    placeholderTextColor={theme.colors.input.placeholder}
                                    style={styles.passwordInput}
                                    accessibilityLabel={question.question}
                                />
                            ) : null}
                            <View style={styles.optionsContainer}>
                                {question.options.map((option, oIndex) => {
                                    const isSelected = selectedOptions.has(oIndex);

                                    return (
                                        <TouchableOpacity
                                            key={oIndex}
                                            style={[
                                                styles.optionButton,
                                                isSelected && styles.optionButtonSelected,
                                                !canInteract && styles.optionButtonDisabled,
                                            ]}
                                            onPress={() => handleOptionToggle(qIndex, oIndex, question.multiSelect === true)}
                                            disabled={!canInteract}
                                            activeOpacity={0.7}
                                        >
                                            {question.multiSelect ? (
                                                <View style={[
                                                    styles.checkboxOuter,
                                                    isSelected && styles.checkboxOuterSelected,
                                                ]}>
                                                    {isSelected && (
                                                        <Ionicons name="checkmark" size={14} color="#fff" />
                                                    )}
                                                </View>
                                            ) : (
                                                <View style={[
                                                    styles.radioOuter,
                                                    isSelected && styles.radioOuterSelected,
                                                ]}>
                                                    {isSelected && <View style={styles.radioInner} />}
                                                </View>
                                            )}
                                            <View style={styles.optionContent}>
                                                <Text style={styles.optionLabel}>{option.label}</Text>
                                                {option.description && (
                                                    <Text style={styles.optionDescription}>{option.description}</Text>
                                                )}
                                            </View>
                                        </TouchableOpacity>
                                    );
                                })}
                                {!isPasswordPrompt && (
                                    <TouchableOpacity
                                        style={[
                                            styles.optionButton,
                                            isOtherSelected && styles.optionButtonSelected,
                                            !canInteract && styles.optionButtonDisabled,
                                        ]}
                                        onPress={() => handleOtherPress(qIndex, question.multiSelect === true)}
                                        disabled={!canInteract}
                                        activeOpacity={0.7}
                                        accessibilityRole={question.multiSelect ? 'checkbox' : 'radio'}
                                        accessibilityState={{ selected: isOtherSelected, checked: isOtherSelected }}
                                    >
                                        {question.multiSelect ? (
                                            <View style={[
                                                styles.checkboxOuter,
                                                isOtherSelected && styles.checkboxOuterSelected,
                                            ]}>
                                                {isOtherSelected && (
                                                    <Ionicons name="checkmark" size={14} color="#fff" />
                                                )}
                                            </View>
                                        ) : (
                                            <View style={[
                                                styles.radioOuter,
                                                isOtherSelected && styles.radioOuterSelected,
                                            ]}>
                                                {isOtherSelected && <View style={styles.radioInner} />}
                                            </View>
                                        )}
                                        <View style={styles.optionContent}>
                                            <Text style={styles.optionLabel}>{t('tools.askUserQuestion.other')}</Text>
                                            <Text style={styles.optionDescription}>
                                                {customAnswers.get(qIndex) || t('tools.askUserQuestion.otherDescription')}
                                            </Text>
                                        </View>
                                    </TouchableOpacity>
                                )}
                            </View>
                        </View>
                    );
                })}

                {canInteract && (
                    <View style={styles.actionsContainer}>
                        <TouchableOpacity
                            style={[
                                styles.submitButton,
                                (!permissionId || !allQuestionsAnswered || isSubmitting) && styles.submitButtonDisabled,
                            ]}
                            onPress={handleSubmit}
                            disabled={!permissionId || !allQuestionsAnswered || isSubmitting}
                            activeOpacity={0.7}
                        >
                            {isSubmitting ? (
                                <ActivityIndicator size="small" color={theme.colors.button.primary.tint} />
                            ) : (
                                <Text style={styles.submitButtonText}>{t('tools.askUserQuestion.submit')}</Text>
                            )}
                        </TouchableOpacity>
                    </View>
                )}
            </View>
        </ToolSectionView>
    );
});
